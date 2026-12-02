#!/usr/bin/env python3
"""CGV IMAX 예매 오픈 알리미 (개인용).

CGV 상영 시간표를 주기적으로 조회해서
  1) 새 회차가 생기면 (= 예매 오픈)
  2) 거의 매진이던 회차에 좌석이 다시 풀리면 (= 취소표)
텔레그램 / ntfy 로 알린다. 예매는 하지 않는다. 알림을 받고 사람이 직접 예매한다.

주의
- CGV 공식 API 가 아니다. 웹사이트가 내부적으로 쓰는 주소라 예고 없이 바뀔 수 있다.
- CGV 가 차단(403)하면 우회하지 않고 멈춰서 알려준다.
- 외부 라이브러리 없이 파이썬 표준 라이브러리만 쓴다 (Python 3.9+).
"""

from __future__ import annotations

import argparse
import csv
import json
import os
import random
import sys
import time
from collections import Counter
from datetime import date, datetime, timedelta, timezone
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
KST = timezone(timedelta(hours=9))  # 한국은 서머타임이 없어 고정 +9 로 충분하다.

SCHEDULE_API = "https://cgv.co.kr/api/v1/booking/searchSchByMov"
BOOKING_URL = "https://cgv.co.kr/cnm/movieBook/movie"
COMPANY_CODE = "A420"
USER_AGENT = "Mozilla/5.0 (compatible; personal-cgv-imax-alert/1.0)"

MIN_INTERVAL_SECONDS = 30  # 이보다 자주 조회하면 차단 위험만 커진다.
WEEKDAYS_KO = "월화수목금토일"


class Blocked(Exception):
    """CGV 가 요청을 거부함 (403/401/429, Cloudflare 페이지 등)."""


class FetchError(Exception):
    """일시적인 네트워크/서버 오류."""


# --------------------------------------------------------------------------
# 시간 / 표시 도우미


def now_kst() -> datetime:
    return datetime.now(KST)


def log(msg: str) -> None:
    line = f"[{now_kst():%Y-%m-%d %H:%M:%S}] {msg}"
    print(line, flush=True)
    try:
        with open(os.path.join(BASE_DIR, "alert.log"), "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except OSError:
        pass


def hhmm(value: str) -> str:
    """'2530' -> '25:30' (CGV 는 자정 넘는 회차를 24시 이후로 표기한다)."""
    v = (value or "").strip()
    return f"{v[:2]}:{v[2:]}" if len(v) == 4 and v.isdigit() else v


def ymd_label(ymd: str) -> str:
    try:
        d = datetime.strptime(ymd, "%Y%m%d").date()
    except ValueError:
        return ymd
    return f"{d.month}/{d.day}({WEEKDAYS_KO[d.weekday()]})"


def to_int(value) -> int | None:
    try:
        return int(str(value).strip())
    except (TypeError, ValueError):
        return None


# --------------------------------------------------------------------------
# CGV 조회


def fetch_day(site_no: str, mov_no: str, ymd: str, timeout: float = 15.0) -> list[dict]:
    """한 극장·한 영화·한 날짜의 회차 목록을 가져온다."""
    query = urlencode(
        {"coCd": COMPANY_CODE, "siteNo": site_no, "scnYmd": ymd, "movNo": mov_no, "rtctlScopCd": "08"}
    )
    req = Request(
        f"{SCHEDULE_API}?{query}",
        headers={"Accept": "application/json", "User-Agent": USER_AGENT},
    )
    try:
        with urlopen(req, timeout=timeout) as resp:
            body = resp.read().decode("utf-8-sig", errors="replace")
    except HTTPError as e:
        if e.code in (401, 403, 429):
            raise Blocked(f"HTTP {e.code}") from None
        raise FetchError(f"HTTP {e.code}") from None
    except (URLError, TimeoutError, OSError) as e:
        raise FetchError(f"연결 실패: {e}") from None
    return parse_payload(body)


def parse_payload(body: str) -> list[dict]:
    try:
        payload = json.loads(body)
    except ValueError:
        if "<html" in body[:500].lower():
            raise Blocked("JSON 대신 HTML 이 왔음 (Cloudflare 차단 페이지일 가능성)") from None
        raise FetchError("JSON 이 아닌 응답") from None
    if not isinstance(payload, dict):
        raise FetchError("응답 형식이 예상과 다름")
    if str(payload.get("statusCode")) != "0":
        raise FetchError(f"CGV 오류: {payload.get('statusMessage') or payload.get('statusCode')}")
    rows = payload.get("data") or []
    if not isinstance(rows, list):
        raise FetchError("data 가 목록이 아님")
    return [normalize_row(r) for r in rows if isinstance(r, dict)]


def normalize_row(r: dict) -> dict:
    return {
        "ymd": str(r.get("scnYmd") or "").strip(),
        "start": str(r.get("scnsrtTm") or "").strip(),
        "end": str(r.get("scnendTm") or "").strip(),
        "screen_no": str(r.get("scnsNo") or "").strip(),
        "screen": str(r.get("expoScnsNm") or r.get("scnsNm") or "").strip(),
        "screen_raw": str(r.get("scnsNm") or "").strip(),
        "fmt": str(r.get("movkndDsplNm") or "").strip(),
        "seq": str(r.get("scnSseq") or "").strip(),
        "free": to_int(r.get("frSeatCnt")),
        "total": to_int(r.get("stcnt")),
        "mov_no": str(r.get("movNo") or "").strip(),
        "mov_name": str(r.get("movNm") or "").strip(),
        "site_no": str(r.get("siteNo") or "").strip(),
        "site_name": str(r.get("siteNm") or "").strip(),
    }


def screen_matches(row: dict, match: str) -> bool:
    if not match:
        return True
    hay = " ".join([row["screen"], row["screen_raw"], row["fmt"]]).upper()
    return match.upper() in hay


def booking_link(row: dict, target: dict) -> str:
    params = {
        "movNo": row.get("mov_no") or target["movNo"],
        "scnYmd": row["ymd"],
        "siteNo": row.get("site_no") or target["siteNo"],
        "siteNm": row.get("site_name") or target.get("siteNm", ""),
    }
    return f"{BOOKING_URL}?{urlencode({k: v for k, v in params.items() if v})}"


def pick_dates(known: set[str], today: date, days_ahead: int, pad: int, full_scan: bool) -> list[str]:
    """매번 전체 기간을 조회하면 요청이 너무 많다.
    평소엔 '이미 열린 날짜 + 그 다음 pad 일'만 보고, 가끔 전체를 훑는다."""
    all_days = [(today + timedelta(days=i)).strftime("%Y%m%d") for i in range(days_ahead)]
    today_s = all_days[0]
    live = sorted(y for y in known if y >= today_s)
    if full_scan or not live:
        return all_days
    last = datetime.strptime(live[-1], "%Y%m%d").date()
    tail = [(last + timedelta(days=i)).strftime("%Y%m%d") for i in range(1, pad + 1)]
    limit = all_days[-1]
    return sorted({today_s, *live, *(y for y in tail if y <= limit)})


# --------------------------------------------------------------------------
# 알림


class Notifier:
    def __init__(self, cfg: dict, dry_run: bool = False):
        tg = cfg.get("telegram") or {}
        nt = cfg.get("ntfy") or {}
        self.tg_token = os.environ.get("TELEGRAM_BOT_TOKEN") or tg.get("bot_token") or ""
        self.tg_chat = os.environ.get("TELEGRAM_CHAT_ID") or str(tg.get("chat_id") or "")
        self.ntfy_topic = os.environ.get("NTFY_TOPIC") or nt.get("topic") or ""
        self.ntfy_server = (nt.get("server") or "https://ntfy.sh").rstrip("/")
        self.dry_run = dry_run

    def configured(self) -> bool:
        return bool((self.tg_token and self.tg_chat) or self.ntfy_topic)

    def send(self, title: str, body: str, link: str | None = None, urgent: bool = True) -> None:
        log(f"알림: {title} | {body.replace(chr(10), ' / ')}")
        if self.dry_run:
            return
        if self.tg_token and self.tg_chat:
            text = f"{title}\n\n{body}" + (f"\n\n예매하기: {link}" if link else "")
            self._post_form(
                f"https://api.telegram.org/bot{self.tg_token}/sendMessage",
                {"chat_id": self.tg_chat, "text": text[:4000], "disable_web_page_preview": "true"},
                "텔레그램",
            )
        if self.ntfy_topic:
            msg = {"topic": self.ntfy_topic, "title": title, "message": body[:3500], "priority": 5 if urgent else 3}
            if link:
                msg["click"] = link
            self._post_json(self.ntfy_server + "/", msg, "ntfy")

    def _post_form(self, url: str, data: dict, name: str) -> None:
        self._post(url, urlencode(data).encode(), "application/x-www-form-urlencoded", name)

    def _post_json(self, url: str, data: dict, name: str) -> None:
        self._post(url, json.dumps(data, ensure_ascii=False).encode("utf-8"), "application/json", name)

    @staticmethod
    def _post(url: str, data: bytes, ctype: str, name: str) -> None:
        for attempt in range(3):
            try:
                with urlopen(Request(url, data=data, headers={"Content-Type": ctype}), timeout=15):
                    return
            except HTTPError as e:
                # 토큰이 URL 에 들어가므로 URL 은 로그에 남기지 않는다.
                log(f"{name} 전송 실패: HTTP {e.code}")
                if e.code < 500:
                    return
            except (URLError, TimeoutError, OSError) as e:
                log(f"{name} 전송 실패: {e}")
            time.sleep(2 * (attempt + 1))


# --------------------------------------------------------------------------
# 감시 로직


def load_json(path: str, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def save_json(path: str, data) -> None:
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=1)
    os.replace(tmp, path)


def record_opens(path: str, detected: datetime, label: str, rows: list[dict]) -> None:
    """새로 감지된 회차를 기록한다. --stats 로 '언제 열리는지' 패턴을 볼 수 있다."""
    new_file = not os.path.exists(path)
    with open(path, "a", newline="", encoding="utf-8-sig") as f:
        w = csv.writer(f)
        if new_file:
            w.writerow(["detected_at_kst", "target", "show_date", "start", "screen", "free", "total"])
        for r in rows:
            w.writerow([detected.isoformat(timespec="seconds"), label, r["ymd"], hhmm(r["start"]),
                        r["screen"], r["free"], r["total"]])


class Watcher:
    def __init__(self, cfg: dict, notifier: Notifier, fetch=fetch_day, sleep=time.sleep,
                 state_path: str | None = None, opens_path: str | None = None):
        self.cfg = cfg
        self.notifier = notifier
        self.fetch = fetch
        self.sleep = sleep
        self.state_path = state_path or os.path.join(BASE_DIR, "state.json")
        self.opens_path = opens_path or os.path.join(BASE_DIR, "opens.csv")
        self.state = load_json(self.state_path, {})
        self.state.setdefault("targets", {})
        self.state.setdefault("cycles", 0)
        self.fail_streak = 0
        self.fail_alerted = False

    # 한 번 조회 + 비교 + 알림. 반환값: 이번 회차 성공 여부
    def run_cycle(self, now: datetime | None = None) -> bool:
        now = now or now_kst()
        ncfg = self.cfg.get("notify", {})
        full_every = max(1, int(self.cfg.get("full_scan_every_n_cycles", 10)))
        full_scan = self.state["cycles"] % full_every == 0
        ok = True
        for target in self.cfg["targets"]:
            try:
                self._run_target(target, now, full_scan, ncfg)
            except Blocked as e:
                ok = False
                self._on_failure(f"CGV 가 요청을 거부했습니다 ({e}).", blocked=True)
                break  # 차단이면 다른 대상도 똑같이 막히므로 바로 멈춘다.
            except FetchError as e:
                ok = False
                self._on_failure(f"[{target.get('label')}] 조회 실패: {e}", blocked=False)
        if ok:
            if self.fail_alerted:
                self.notifier.send("CGV 알리미 복구", "조회가 다시 정상적으로 됩니다.", urgent=False)
            self.fail_streak = 0
            self.fail_alerted = False
        self.state["cycles"] += 1
        save_json(self.state_path, self.state)
        return ok

    def _on_failure(self, msg: str, blocked: bool) -> None:
        self.fail_streak += 1
        log(msg + f" (연속 실패 {self.fail_streak}회)")
        threshold = int(self.cfg.get("alert_after_consecutive_failures", 3))
        if self.fail_streak >= threshold and not self.fail_alerted:
            extra = (
                "\nCGV 가 이 PC 의 자동 조회를 막고 있습니다. 알리미가 동작하지 않는 상태이니 앱에서 직접 확인하세요."
                if blocked else ""
            )
            self.notifier.send("CGV 알리미 오류", msg + extra, urgent=False)
            self.fail_alerted = True

    def _run_target(self, target: dict, now: datetime, full_scan: bool, ncfg: dict) -> None:
        label = target.get("label") or target["movNo"]
        key = f"{target['movNo']}|{target['siteNo']}"
        first_run = key not in self.state["targets"]
        prev: dict = self.state["targets"].setdefault(key, {})
        match = target.get("screen_match", "IMAX")
        gap = float(self.cfg.get("request_gap_seconds", 1.0))

        ymds = pick_dates({k.split("_", 1)[0] for k in prev}, now.date(),
                          int(target.get("days_ahead", 21)), int(target.get("lookahead_pad", 3)), full_scan)

        rows_by_day: dict[str, list[dict]] = {}
        for i, ymd in enumerate(ymds):
            if i:
                self.sleep(gap)
            rows = []
            for r in self.fetch(target["siteNo"], target["movNo"], ymd):
                r["ymd"] = r["ymd"] or ymd
                if r["ymd"] == ymd and screen_matches(r, match):
                    rows.append(r)
            rows_by_day[ymd] = rows

        threshold = int(ncfg.get("seats_freed_when_prev_at_or_below", 10))
        min_gain = int(ncfg.get("seats_freed_min_gain", 1))
        cooldown = int(ncfg.get("seats_freed_cooldown_seconds", 600))
        ts = int(now.timestamp())

        new_rows, freed = [], []
        current: dict = {k: v for k, v in prev.items() if k.split("_", 1)[0] not in rows_by_day}
        for ymd, rows in rows_by_day.items():
            for r in rows:
                k = f"{ymd}_{r['screen_no']}_{r['start']}"
                old = prev.get(k)
                cur = {"free": r["free"], "total": r["total"], "screen": r["screen"],
                       "start": r["start"], "notified": (old or {}).get("notified", 0)}
                current[k] = cur
                if old is None:
                    new_rows.append(r)
                    continue
                if (ncfg.get("seats_freed", True) and r["free"] is not None and old.get("free") is not None
                        and old["free"] <= threshold and r["free"] - old["free"] >= min_gain
                        and ts - old.get("notified", 0) >= cooldown):
                    freed.append((r, old["free"]))
                    cur["notified"] = ts

        # 지난 날짜는 상태에서 정리
        today_s = now.strftime("%Y%m%d")
        self.state["targets"][key] = {k: v for k, v in current.items() if k[:8] >= today_s}

        if first_run:
            log(f"[{label}] 첫 실행: 이미 열린 회차 {len(new_rows)}개를 기준으로 저장 (알림 없음)")
            return

        log(f"[{label}] {len(ymds)}일 조회 ({ymds[0]}~{ymds[-1]}): 새 회차 {len(new_rows)}, 취소표 {len(freed)}")

        if new_rows and ncfg.get("new_showtime", True):
            record_opens(self.opens_path, now, label, new_rows)
            new_rows.sort(key=lambda r: (r["ymd"], r["start"]))
            lines = []
            for ymd in sorted({r["ymd"] for r in new_rows}):
                times = ", ".join(
                    f"{hhmm(r['start'])}" + (f"(잔여 {r['free']})" if r["free"] is not None else "")
                    for r in new_rows if r["ymd"] == ymd
                )
                lines.append(f"{ymd_label(ymd)}: {times}")
            self.notifier.send(f"🎬 예매 오픈: {label}", "\n".join(lines), booking_link(new_rows[0], target))

        for r, before in freed:
            self.notifier.send(
                f"🎟 취소표: {label}",
                f"{ymd_label(r['ymd'])} {hhmm(r['start'])} {r['screen']}: 잔여 {before} → {r['free']}",
                booking_link(r, target),
            )


# --------------------------------------------------------------------------
# 통계: 언제 열렸나


def print_stats(path: str) -> None:
    try:
        with open(path, encoding="utf-8-sig") as f:
            rows = list(csv.DictReader(f))
    except OSError:
        print("아직 기록이 없습니다. 알리미가 새 회차를 감지하면 opens.csv 에 쌓입니다.")
        return
    # 같은 시점에 한꺼번에 열린 회차는 '오픈 1건'으로 센다.
    events = sorted({(r["target"], r["detected_at_kst"]) for r in rows})
    if not events:
        print("기록이 비어 있습니다.")
        return
    hours, days = Counter(), Counter()
    print(f"감지된 오픈 {len(events)}건 (회차 {len(rows)}개)\n")
    for target, at in events:
        dt = datetime.fromisoformat(at)
        hours[dt.hour] += 1
        days[WEEKDAYS_KO[dt.weekday()]] += 1
        print(f"  {dt:%Y-%m-%d %H:%M} ({WEEKDAYS_KO[dt.weekday()]})  {target}")
    print("\n시간대별:")
    for h in range(24):
        if hours[h]:
            print(f"  {h:02d}시  {'█' * hours[h]} {hours[h]}")
    print("\n요일별:")
    for d in WEEKDAYS_KO:
        if days[d]:
            print(f"  {d}  {'█' * days[d]} {days[d]}")
    print("\n* 감지 시각은 실제 오픈보다 최대 '조회 간격'만큼 늦을 수 있습니다.")


# --------------------------------------------------------------------------


def load_config(path: str) -> dict:
    cfg = load_json(path, None)
    if cfg is None:
        sys.exit(f"설정 파일을 읽을 수 없습니다: {path}\nconfig.example.json 을 config.json 으로 복사해서 수정하세요.")
    for t in cfg.get("targets", []):
        for field in ("movNo", "siteNo"):
            if not str(t.get(field, "")).strip().isdigit():
                sys.exit(f"targets 의 '{t.get('label', '?')}' 에 {field} 를 숫자로 넣어주세요. (README 참고)")
    if not cfg.get("targets"):
        sys.exit("config.json 에 targets 가 없습니다.")
    return cfg


def main(argv=None) -> None:
    ap = argparse.ArgumentParser(description="CGV IMAX 예매 오픈 알리미")
    ap.add_argument("--config", default=os.path.join(BASE_DIR, "config.json"))
    ap.add_argument("--once", action="store_true", help="한 번만 조회하고 끝내기 (동작 확인용)")
    ap.add_argument("--test-notify", action="store_true", help="테스트 알림만 보내기")
    ap.add_argument("--stats", action="store_true", help="지금까지 감지된 오픈 시각 통계")
    ap.add_argument("--dry-run", action="store_true", help="알림을 보내지 않고 화면에만 출력")
    args = ap.parse_args(argv)

    if args.stats:
        print_stats(os.path.join(BASE_DIR, "opens.csv"))
        return

    cfg = load_config(args.config)
    notifier = Notifier(cfg, dry_run=args.dry_run)
    if not notifier.configured() and not args.dry_run:
        sys.exit("알림 설정이 없습니다. config.json 의 telegram 또는 ntfy 를 채우세요.")

    if args.test_notify:
        notifier.send("CGV 알리미 테스트", "이 알림이 보이면 설정이 끝났습니다.", urgent=False)
        return

    watcher = Watcher(cfg, notifier)
    if args.once:
        ok = watcher.run_cycle()
        print("성공" if ok else "실패: 위 로그를 확인하세요.")
        return

    interval = max(MIN_INTERVAL_SECONDS, int(cfg.get("interval_seconds", 60)))
    log(f"시작: {interval}초 간격, 대상 {len(cfg['targets'])}개. 끄려면 Ctrl+C")
    while True:
        try:
            watcher.run_cycle()
        except Exception as e:  # 예상 못 한 오류로 프로그램이 죽지 않게
            log(f"예상치 못한 오류: {e!r}")
        # 실패가 이어지면 조회 간격을 늘린다 (최대 10배, 30분 상한).
        backoff = min(2 ** watcher.fail_streak, 10) if watcher.fail_streak else 1
        time.sleep(min(interval * backoff, 1800) + random.uniform(0, 5))


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print("\n종료합니다.")
