// CGV IMAX 예매 오픈 알리미: Cloudflare Workers 버전.
// 1분마다(cron) CGV 시간표를 조회해 새 IMAX 회차 / 취소표가 생기면 텔레그램·ntfy로 알린다.
// 예매나 결제는 하지 않는다. CGV가 차단(403 등)하면 우회하지 않고 알린 뒤 10분에 한 번만 다시 시도한다.
//
// 무료 플랜 제한에 맞춘 설계:
//   - KV 쓰기는 하루 1,000회까지라, 상태가 실제로 바뀔 때만 저장한다.
//     (좌석 수 변화만 있으면 3분에 한 번까지만 저장)
//   - 실행 횟수 카운터 같은 '매분 바뀌는 값'은 저장하지 않는다.

const API = "https://cgv.co.kr/api/v1/booking/searchSchByMov";
const BOOKING = "https://cgv.co.kr/cnm/movieBook/movie";
const UA = "Mozilla/5.0 (compatible; personal-cgv-imax-alert/1.0)";
const WEEKDAYS = "일월화수목금토"; // JS getUTCDay(): 0=일
const KST_OFFSET_MS = 9 * 3600 * 1000;
const SEAT_ONLY_WRITE_GAP_MS = 3 * 60 * 1000;
const BLOCKED_RETRY_EVERY_MIN = 10;
const MAX_OPENS_LOG = 500;

export class Blocked extends Error {}
export class FetchError extends Error {}

// ---------------------------------------------------------------- helpers

export function kstParts(date) {
  const k = new Date(date.getTime() + KST_OFFSET_MS);
  const ymd = `${k.getUTCFullYear()}${String(k.getUTCMonth() + 1).padStart(2, "0")}${String(k.getUTCDate()).padStart(2, "0")}`;
  return { ymd, minuteOfDay: k.getUTCHours() * 60 + k.getUTCMinutes(), iso: k.toISOString().slice(0, 19) + "+09:00" };
}

export function addDays(ymd, n) {
  const d = new Date(Date.UTC(+ymd.slice(0, 4), +ymd.slice(4, 6) - 1, +ymd.slice(6, 8) + n));
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}`;
}

export function ymdLabel(ymd) {
  const d = new Date(Date.UTC(+ymd.slice(0, 4), +ymd.slice(4, 6) - 1, +ymd.slice(6, 8)));
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}(${WEEKDAYS[d.getUTCDay()]})`;
}

export const hhmm = (v) => (/^\d{4}$/.test(v || "") ? `${v.slice(0, 2)}:${v.slice(2)}` : v || "");

const toInt = (v) => {
  const n = parseInt(String(v ?? "").trim(), 10);
  return Number.isFinite(n) ? n : null;
};

export function normalizeRow(r) {
  const s = (k) => String(r[k] ?? "").trim();
  return {
    ymd: s("scnYmd"), start: s("scnsrtTm"), screenNo: s("scnsNo"),
    screen: s("expoScnsNm") || s("scnsNm"), screenRaw: s("scnsNm"), fmt: s("movkndDsplNm"),
    free: toInt(r.frSeatCnt), total: toInt(r.stcnt),
    movNo: s("movNo"), siteNo: s("siteNo"), siteName: s("siteNm"),
  };
}

export function screenMatches(row, match) {
  if (!match) return true;
  return [row.screen, row.screenRaw, row.fmt].join(" ").toUpperCase().includes(match.toUpperCase());
}

export function bookingLink(row, target) {
  const p = new URLSearchParams();
  const add = (k, v) => v && p.set(k, v);
  add("movNo", row.movNo || target.movNo);
  add("scnYmd", row.ymd);
  add("siteNo", row.siteNo || target.siteNo);
  add("siteNm", row.siteName || target.siteNm);
  return `${BOOKING}?${p}`;
}

export function pickDates(knownYmds, today, daysAhead, pad, fullScan) {
  const all = Array.from({ length: daysAhead }, (_, i) => addDays(today, i));
  const live = [...knownYmds].filter((y) => y >= today).sort();
  if (fullScan || !live.length) return all;
  const last = live[live.length - 1];
  const tail = Array.from({ length: pad }, (_, i) => addDays(last, i + 1)).filter((y) => y <= all[all.length - 1]);
  return [...new Set([today, ...live, ...tail])].sort();
}

// ---------------------------------------------------------------- CGV

export function parsePayload(text) {
  let j;
  try {
    j = JSON.parse(text);
  } catch {
    if (/<html/i.test(text.slice(0, 500))) throw new Blocked("JSON 대신 HTML 응답 (Cloudflare 차단 페이지일 가능성)");
    throw new FetchError("JSON 이 아닌 응답");
  }
  if (!j || typeof j !== "object") throw new FetchError("응답 형식이 예상과 다름");
  if (String(j.statusCode) !== "0") throw new FetchError(`CGV 오류: ${j.statusMessage || j.statusCode}`);
  if (j.data != null && !Array.isArray(j.data)) throw new FetchError("data 가 목록이 아님");
  return (j.data || []).filter((r) => r && typeof r === "object").map(normalizeRow);
}

export async function fetchDay(fetchFn, siteNo, movNo, ymd) {
  const q = new URLSearchParams({ coCd: "A420", siteNo, scnYmd: ymd, movNo, rtctlScopCd: "08" });
  let res;
  try {
    res = await fetchFn(`${API}?${q}`, { headers: { Accept: "application/json", "User-Agent": UA } });
  } catch (e) {
    throw new FetchError(`연결 실패: ${e.message}`);
  }
  if ([401, 403, 429].includes(res.status)) throw new Blocked(`HTTP ${res.status}`);
  if (!res.ok) throw new FetchError(`HTTP ${res.status}`);
  return parsePayload(await res.text());
}

// ---------------------------------------------------------------- notify

export function makeNotifier(env, fetchFn) {
  return async function send(title, body, link, urgent = true) {
    console.log(`알림: ${title} | ${body.replace(/\n/g, " / ")}`);
    const jobs = [];
    if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
      const text = `${title}\n\n${body}${link ? `\n\n예매하기: ${link}` : ""}`.slice(0, 4000);
      jobs.push(fetchFn(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text, disable_web_page_preview: true }),
      }));
    }
    if (env.NTFY_TOPIC) {
      const msg = { topic: env.NTFY_TOPIC, title, message: body.slice(0, 3500), priority: urgent ? 5 : 3 };
      if (link) msg.click = link;
      jobs.push(fetchFn(`${(env.NTFY_SERVER || "https://ntfy.sh").replace(/\/$/, "")}/`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(msg),
      }));
    }
    const results = await Promise.allSettled(jobs);
    // 토큰이 URL 에 있으므로 URL 은 로그에 남기지 않는다.
    results.forEach((r) => {
      if (r.status === "rejected") console.log(`알림 전송 실패: ${r.reason}`);
      else if (!r.value.ok) console.log(`알림 전송 실패: HTTP ${r.value.status}`);
    });
  };
}

// ---------------------------------------------------------------- cycle

export function loadConfig(env) {
  const cfg = typeof env.CONFIG === "string" ? JSON.parse(env.CONFIG) : env.CONFIG;
  if (!cfg || !Array.isArray(cfg.targets) || !cfg.targets.length) throw new Error("CONFIG.targets 가 없습니다");
  for (const t of cfg.targets) {
    if (!/^\d+$/.test(String(t.movNo || "")) || !/^\d+$/.test(String(t.siteNo || ""))) {
      throw new Error(`'${t.label || "?"}' 의 movNo/siteNo 를 숫자로 넣어주세요`);
    }
  }
  return cfg;
}

const emptyState = () => ({ targets: {}, fail: { streak: 0, alerted: false }, savedAt: 0 });

export async function runCycle(env, now, deps = {}) {
  const fetchFn = deps.fetch || fetch;
  const send = deps.send || makeNotifier(env, fetchFn);
  const cfg = loadConfig(env);
  const notify = cfg.notify || {};
  const { ymd: today, minuteOfDay, iso } = kstParts(now);
  const nowMs = now.getTime();

  const state = (await env.STATE.get("state", "json")) || emptyState();
  const before = JSON.stringify(state);

  // 차단 상태면 10분에 한 번만 시도 (요청도, KV 쓰기도 아낀다)
  if (state.fail.alerted && minuteOfDay % BLOCKED_RETRY_EVERY_MIN !== 0) return { skipped: true };

  const fullScan = minuteOfDay % Math.max(1, cfg.full_scan_every_n_minutes || 10) === 0;
  const threshold = notify.seats_freed_when_prev_at_or_below ?? 10;
  const minGain = notify.seats_freed_min_gain ?? 1;
  const cooldownMs = (notify.seats_freed_cooldown_seconds ?? 600) * 1000;

  let ok = true;
  let structural = false; // 회차 목록 자체가 바뀌었는지 (바로 저장해야 함)
  const opens = [];

  for (const target of cfg.targets) {
    const key = `${target.movNo}|${target.siteNo}`;
    const firstRun = !(key in state.targets);
    const prev = state.targets[key] || {};
    let rowsByDay;
    try {
      const ymds = pickDates(new Set(Object.keys(prev).map((k) => k.slice(0, 8))), today,
        target.days_ahead ?? 21, target.lookahead_pad ?? 3, fullScan);
      rowsByDay = {};
      for (const ymd of ymds) {
        rowsByDay[ymd] = (await fetchDay(fetchFn, target.siteNo, target.movNo, ymd))
          .map((r) => ({ ...r, ymd: r.ymd || ymd }))
          .filter((r) => r.ymd === ymd && screenMatches(r, target.screen_match ?? "IMAX"));
      }
    } catch (e) {
      ok = false;
      const blocked = e instanceof Blocked;
      if (!state.fail.alerted) state.fail.streak += 1; // 알린 뒤엔 값을 안 바꿔 KV 쓰기를 아낀다
      console.log(`[${target.label}] ${blocked ? "CGV 가 거부" : "조회 실패"}: ${e.message} (연속 ${state.fail.streak})`);
      if (state.fail.streak >= (cfg.alert_after_consecutive_failures ?? 3) && !state.fail.alerted) {
        await send("CGV 알리미 오류",
          `${e.message}${blocked ? "\nCGV 가 이 서버의 조회를 막고 있습니다. 10분마다 다시 시도합니다. 그동안은 앱에서 직접 확인하세요." : ""}`,
          null, false);
        state.fail.alerted = true;
      }
      if (blocked) break;
      continue;
    }

    const next = Object.fromEntries(Object.entries(prev).filter(([k]) => !(k.slice(0, 8) in rowsByDay) && k.slice(0, 8) >= today));
    const newRows = [];
    const freed = [];
    for (const rows of Object.values(rowsByDay)) {
      for (const r of rows) {
        const k = `${r.ymd}_${r.screenNo}_${r.start}`;
        const old = prev[k];
        const cur = { f: r.free !== null && r.free <= threshold ? r.free : null, n: old?.n || 0 };
        next[k] = cur;
        if (!old) { newRows.push(r); continue; }
        if (notify.seats_freed !== false && old.f !== null && r.free !== null
            && r.free - old.f >= minGain && nowMs - (old.n || 0) >= cooldownMs) {
          freed.push([r, old.f]);
          cur.n = nowMs;
        }
      }
    }
    if (Object.keys(next).sort().join() !== Object.keys(prev).sort().join() || firstRun || freed.length) structural = true;
    state.targets[key] = next;

    if (firstRun) { console.log(`[${target.label}] 첫 실행: 회차 ${newRows.length}개 기준 저장`); continue; }
    console.log(`[${target.label}] 새 회차 ${newRows.length}, 취소표 ${freed.length}`);

    if (newRows.length && notify.new_showtime !== false) {
      newRows.sort((a, b) => (a.ymd + a.start).localeCompare(b.ymd + b.start));
      const lines = [...new Set(newRows.map((r) => r.ymd))].map((ymd) =>
        `${ymdLabel(ymd)}: ` + newRows.filter((r) => r.ymd === ymd)
          .map((r) => hhmm(r.start) + (r.free !== null ? `(잔여 ${r.free})` : "")).join(", "));
      await send(`🎬 예매 오픈: ${target.label}`, lines.join("\n"), bookingLink(newRows[0], target));
      newRows.forEach((r) => opens.push({ at: iso, target: target.label, date: r.ymd, start: hhmm(r.start), free: r.free }));
    }
    for (const [r, was] of freed) {
      await send(`🎟 취소표: ${target.label}`, `${ymdLabel(r.ymd)} ${hhmm(r.start)} ${r.screen}: 잔여 ${was} → ${r.free}`, bookingLink(r, target));
    }
  }

  if (ok && state.fail.streak) {
    if (state.fail.alerted) await send("CGV 알리미 복구", "조회가 다시 정상적으로 됩니다.", null, false);
    state.fail = { streak: 0, alerted: false };
  }

  // 저장: 회차 목록/실패 상태가 바뀌었으면 즉시, 좌석 수만 바뀌었으면 3분에 한 번까지
  const changed = JSON.stringify({ ...state, savedAt: 0 }) !== JSON.stringify({ ...JSON.parse(before), savedAt: 0 });
  const failChanged = JSON.stringify(state.fail) !== JSON.stringify(JSON.parse(before).fail);
  if (changed && (structural || failChanged || nowMs - state.savedAt >= SEAT_ONLY_WRITE_GAP_MS)) {
    state.savedAt = nowMs;
    await env.STATE.put("state", JSON.stringify(state));
  }
  if (opens.length) {
    const log = (await env.STATE.get("opens", "json")) || [];
    await env.STATE.put("opens", JSON.stringify([...log, ...opens].slice(-MAX_OPENS_LOG)));
  }
  return { ok, opens: opens.length };
}

// ---------------------------------------------------------------- stats

export function summarizeOpens(log) {
  const events = [...new Map(log.map((o) => [`${o.target}|${o.at}`, o])).values()];
  const hours = {}, days = {};
  for (const o of events) {
    const d = new Date(Date.parse(o.at)); // at 은 +09:00 포함
    const k = new Date(d.getTime() + KST_OFFSET_MS);
    const h = `${String(k.getUTCHours()).padStart(2, "0")}시`;
    const w = WEEKDAYS[k.getUTCDay()];
    hours[h] = (hours[h] || 0) + 1;
    days[w] = (days[w] || 0) + 1;
  }
  return {
    note: "감지 시각은 실제 오픈보다 최대 1분(차단 중엔 10분) 늦을 수 있습니다.",
    opens: events.length, showtimes: log.length,
    byHour: Object.fromEntries(Object.entries(hours).sort()),
    byWeekday: days,
    recent: events.slice(-20).reverse().map((o) => `${o.at} ${o.target} → ${o.date}`),
  };
}

function renderStatsHtml(s) {
  const bar = (n, max) => {
    const pct = max ? Math.round((n / max) * 100) : 0;
    return `<div class="bar-wrap"><div class="bar" style="width:${pct}%"></div><span class="cnt">${n}</span></div>`;
  };
  const hourRows = Object.entries(s.byHour).map(([h, n]) =>
    `<tr><td>${h}</td><td>${bar(n, Math.max(...Object.values(s.byHour)))}</td></tr>`).join("");
  const dayOrder = "일월화수목금토".split("").filter((d) => s.byWeekday[d]);
  const dayRows = dayOrder.map((d) =>
    `<tr><td>${d}요일</td><td>${bar(s.byWeekday[d], Math.max(...Object.values(s.byWeekday)))}</td></tr>`).join("");
  const recentRows = s.recent.map((r) => `<li>${r}</li>`).join("");

  return `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>CGV IMAX 오픈 통계</title>
<style>
  :root { --bg:#0f1117; --card:#1a1d27; --accent:#e53935; --text:#e8eaf0; --sub:#8b90a0; --bar:#e53935; }
  * { box-sizing:border-box; margin:0; padding:0; }
  body { background:var(--bg); color:var(--text); font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif; padding:1.5rem 1rem 3rem; max-width:640px; margin:0 auto; }
  h1 { font-size:1.3rem; font-weight:700; margin-bottom:.3rem; }
  .sub { color:var(--sub); font-size:.8rem; margin-bottom:1.5rem; }
  .cards { display:grid; grid-template-columns:1fr 1fr; gap:.75rem; margin-bottom:1.5rem; }
  .card { background:var(--card); border-radius:.75rem; padding:1rem 1.25rem; }
  .card-label { font-size:.7rem; color:var(--sub); text-transform:uppercase; letter-spacing:.05em; margin-bottom:.25rem; }
  .card-value { font-size:2rem; font-weight:700; color:var(--accent); }
  .card-unit { font-size:.9rem; color:var(--sub); }
  section { background:var(--card); border-radius:.75rem; padding:1rem 1.25rem; margin-bottom:1rem; }
  h2 { font-size:.85rem; color:var(--sub); text-transform:uppercase; letter-spacing:.05em; margin-bottom:.75rem; }
  table { width:100%; border-collapse:collapse; }
  td { padding:.35rem 0; vertical-align:middle; }
  td:first-child { width:3.5rem; font-size:.85rem; white-space:nowrap; }
  .bar-wrap { display:flex; align-items:center; gap:.5rem; }
  .bar { height:14px; background:var(--bar); border-radius:3px; min-width:3px; transition:width .3s; }
  .cnt { font-size:.8rem; color:var(--sub); }
  ul { list-style:none; padding:0; }
  li { font-size:.8rem; color:var(--sub); padding:.2rem 0; border-bottom:1px solid #ffffff0a; font-variant-numeric:tabular-nums; }
  li:last-child { border-bottom:none; }
  .note { font-size:.72rem; color:var(--sub); margin-top:.5rem; opacity:.7; }
  .empty { color:var(--sub); font-size:.85rem; text-align:center; padding:1rem 0; }
</style>
</head>
<body>
<h1>CGV IMAX 오픈 통계</h1>
<p class="sub">1분마다 감시 중 · 감지 시각은 실제 오픈보다 최대 1분 늦을 수 있습니다</p>
<div class="cards">
  <div class="card"><div class="card-label">감지한 오픈 횟수</div><div class="card-value">${s.opens}<span class="card-unit">회</span></div></div>
  <div class="card"><div class="card-label">감지한 회차 수</div><div class="card-value">${s.showtimes}<span class="card-unit">건</span></div></div>
</div>
<section>
  <h2>시간대별</h2>
  ${s.opens ? `<table>${hourRows}</table>` : '<p class="empty">아직 데이터 없음</p>'}
</section>
<section>
  <h2>요일별</h2>
  ${s.opens ? `<table>${dayRows}</table>` : '<p class="empty">아직 데이터 없음</p>'}
</section>
<section>
  <h2>최근 감지 기록 (최대 20건)</h2>
  ${s.recent.length ? `<ul>${recentRows}</ul>` : '<p class="empty">아직 데이터 없음</p>'}
  <p class="note">${s.note}</p>
</section>
</body>
</html>`;
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runCycle(env, new Date(event.scheduledTime)).catch((e) => console.log(`예상치 못한 오류: ${e.stack || e}`)));
  },

  // GET /stats?key=STATS_KEY  → 오픈 시각 통계 HTML (STATS_KEY 시크릿을 설정했을 때만)
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== "/stats" || !env.STATS_KEY || url.searchParams.get("key") !== env.STATS_KEY) {
      return new Response("Not found", { status: 404 });
    }
    const log = (await env.STATE.get("opens", "json")) || [];
    const s = summarizeOpens(log);
    return new Response(renderStatsHtml(s), {
      headers: { "Content-Type": "text/html;charset=UTF-8", "Cache-Control": "no-store" },
    });
  },
};
