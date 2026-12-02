// 실제 CGV 에 요청하지 않고 가짜 fetch / 가짜 KV 로 Worker 로직을 검사한다.
// 실행: node --test test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { runCycle, pickDates, parsePayload, Blocked, summarizeOpens, kstParts } from "../src/worker.js";

const CONFIG = {
  targets: [{ label: "듄3 용아맥", movNo: "30001999", siteNo: "0013", screen_match: "IMAX", days_ahead: 21, lookahead_pad: 3 }],
  full_scan_every_n_minutes: 10,
  alert_after_consecutive_failures: 2,
  notify: { seats_freed_when_prev_at_or_below: 10, seats_freed_cooldown_seconds: 600 },
};

// 2026-12-02 11:00 KST
const T0 = Date.UTC(2026, 11, 2, 2, 0);
const at = (min) => new Date(T0 + min * 60000);

const raw = (ymd, start, free, screen = "IMAX관", fmt = "IMAX LASER 2D") => ({
  scnYmd: ymd, scnsrtTm: start, scnendTm: "2359", scnsNo: screen === "IMAX관" ? "018" : "002", scnsNm: screen,
  expoScnsNm: screen, movkndDsplNm: fmt, frSeatCnt: String(free), stcnt: "624", movNo: "30001999",
  movNm: "듄-파트 3", siteNo: "0013", siteNm: "CGV 용산아이파크몰",
});

function setup() {
  const kv = new Map();
  let writes = 0;
  const env = {
    CONFIG: JSON.stringify(CONFIG),
    STATE: {
      get: async (k, type) => (kv.has(k) ? (type === "json" ? JSON.parse(kv.get(k)) : kv.get(k)) : null),
      put: async (k, v) => { writes++; kv.set(k, v); },
    },
  };
  const cgv = { days: {}, status: 200, body: null, calls: 0 };
  const fetch = async (url) => {
    cgv.calls++;
    const ymd = new URL(url).searchParams.get("scnYmd");
    if (cgv.body) return new Response(cgv.body, { status: cgv.status });
    return new Response(JSON.stringify({ statusCode: 0, data: cgv.days[ymd] || [] }), { status: cgv.status });
  };
  const sent = [];
  const send = async (title, body, link) => { sent.push({ title, body, link }); };
  return { env, cgv, sent, deps: { fetch, send }, kv, writes: () => writes };
}

test("첫 실행은 기준선만 저장하고 알림 없음", async () => {
  const s = setup();
  s.cgv.days["20261222"] = [raw("20261222", "0700", 263)];
  await runCycle(s.env, at(0), s.deps);
  assert.equal(s.sent.length, 0);
});

test("새 회차가 생기면 링크와 함께 알리고 opens 에 기록", async () => {
  const s = setup();
  await runCycle(s.env, at(0), s.deps);
  s.cgv.days["20261222"] = [raw("20261222", "2530", 261), raw("20261222", "0700", 263)];
  await runCycle(s.env, at(1), s.deps);
  assert.equal(s.sent.length, 1);
  assert.match(s.sent[0].title, /예매 오픈/);
  assert.equal(s.sent[0].body, "12/22(화): 07:00(잔여 263), 25:30(잔여 261)");
  assert.match(s.sent[0].link, /movNo=30001999/);
  assert.equal(JSON.parse(s.kv.get("opens")).length, 2);
  // 같은 상태가 이어지면 다시 안 알림
  await runCycle(s.env, at(2), s.deps);
  assert.equal(s.sent.length, 1);
});

test("IMAX 가 아닌 회차는 무시", async () => {
  const s = setup();
  await runCycle(s.env, at(0), s.deps);
  s.cgv.days["20261222"] = [raw("20261222", "0900", 100, "2관", "2D")];
  await runCycle(s.env, at(1), s.deps);
  assert.equal(s.sent.length, 0);
});

test("거의 매진이던 회차에 자리가 풀리면 취소표 알림, 쿨다운 지킴", async () => {
  const s = setup();
  s.cgv.days["20261222"] = [raw("20261222", "1310", 3), raw("20261222", "0700", 200)];
  await runCycle(s.env, at(0), s.deps);
  s.cgv.days["20261222"] = [raw("20261222", "1310", 5), raw("20261222", "0700", 230)];
  await runCycle(s.env, at(1), s.deps);
  assert.equal(s.sent.length, 1);
  assert.match(s.sent[0].body, /잔여 3 → 5/);
  s.cgv.days["20261222"] = [raw("20261222", "1310", 8), raw("20261222", "0700", 230)];
  await runCycle(s.env, at(2), s.deps);
  assert.equal(s.sent.length, 1);
});

test("상태가 그대로면 KV 에 쓰지 않음 (무료 플랜 하루 1,000회 제한)", async () => {
  const s = setup();
  s.cgv.days["20261222"] = [raw("20261222", "0700", 263)];
  await runCycle(s.env, at(0), s.deps);
  const w = s.writes();
  for (let m = 1; m <= 30; m++) await runCycle(s.env, at(m), s.deps);
  assert.equal(s.writes(), w);
});

test("좌석 수만 바뀌면 3분에 한 번까지만 저장", async () => {
  const s = setup();
  s.cgv.days["20261222"] = [raw("20261222", "1310", 3)];
  await runCycle(s.env, at(0), s.deps);
  const w = s.writes();
  // 잔여가 3 -> 2 -> 1 -> 0 으로 매분 줄어듦 (알림 대상 아님)
  for (const [m, f] of [[1, 2], [2, 1], [3, 0]]) {
    s.cgv.days["20261222"] = [raw("20261222", "1310", f)];
    await runCycle(s.env, at(m), s.deps);
  }
  assert.equal(s.writes() - w, 1);
});

test("403 이면 임계치 후 한 번만 알리고, 이후엔 10분에 한 번만 시도, 복구 알림", async () => {
  const s = setup();
  await runCycle(s.env, at(0), s.deps);
  s.cgv.status = 403;
  s.cgv.body = "<!DOCTYPE html><html>blocked</html>";
  await runCycle(s.env, at(1), s.deps);
  assert.equal(s.sent.length, 0);
  await runCycle(s.env, at(2), s.deps);
  assert.equal(s.sent.length, 1);
  assert.match(s.sent[0].title, /오류/);
  const calls = s.cgv.calls;
  for (let m = 3; m <= 9; m++) await runCycle(s.env, at(m), s.deps);
  assert.equal(s.cgv.calls, calls); // 11:03~11:09 는 건너뜀
  s.cgv.status = 200;
  s.cgv.body = null;
  await runCycle(s.env, at(10), s.deps); // 11:10 재시도
  assert.match(s.sent.at(-1).title, /복구/);
});

test("일시적 실패 후에도 가짜 '새 회차' 알림이 없음", async () => {
  const s = setup();
  s.cgv.days["20261222"] = [raw("20261222", "0700", 263)];
  await runCycle(s.env, at(0), s.deps);
  s.cgv.status = 500;
  await runCycle(s.env, at(1), s.deps);
  s.cgv.status = 200;
  await runCycle(s.env, at(2), s.deps);
  assert.equal(s.sent.filter((n) => /오픈/.test(n.title)).length, 0);
});

test("pickDates: 열린 날짜 + 다음 3일", () => {
  assert.deepEqual(pickDates(new Set(["20261216", "20261222"]), "20261202", 30, 3, false),
    ["20261202", "20261216", "20261222", "20261223", "20261224", "20261225"]);
  assert.equal(pickDates(new Set(), "20261202", 21, 3, false).length, 21);
  assert.equal(pickDates(new Set(["20261222"]), "20261230", 3, 3, false).at(-1), "20270101");
});

test("parsePayload: HTML 은 차단으로 판단", () => {
  assert.throws(() => parsePayload("<html>cf</html>"), Blocked);
});

test("kstParts / summarizeOpens", () => {
  assert.deepEqual(kstParts(at(0)).ymd, "20261202");
  assert.equal(kstParts(at(0)).minuteOfDay, 11 * 60);
  const s = summarizeOpens([
    { at: "2026-12-01T23:41:10+09:00", target: "A", date: "20261222" },
    { at: "2026-12-01T23:41:10+09:00", target: "A", date: "20261222" },
    { at: "2026-11-28T02:05:00+09:00", target: "A", date: "20261219" },
  ]);
  assert.equal(s.opens, 2);
  assert.deepEqual(s.byHour, { "02시": 1, "23시": 1 });
  assert.deepEqual(s.byWeekday, { 화: 1, 토: 1 });
});
