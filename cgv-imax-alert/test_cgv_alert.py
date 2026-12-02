"""CGV 에 실제로 요청하지 않고 가짜 응답으로 감시 로직을 검사한다.
실행: python -m unittest test_cgv_alert -v
"""

import json
import os
import tempfile
import unittest
from contextlib import redirect_stdout
from datetime import date, datetime
from io import StringIO

import cgv_alert as ca

NOW = datetime(2026, 12, 2, 11, 0, tzinfo=ca.KST)


def raw(ymd, start, free, screen="IMAX관", fmt="IMAX LASER 2D", scns="018"):
    return {"scnYmd": ymd, "scnsrtTm": start, "scnendTm": "2359", "scnsNo": scns, "scnsNm": screen,
            "expoScnsNm": screen, "movkndDsplNm": fmt, "scnSseq": "1", "frSeatCnt": str(free),
            "stcnt": "624", "movNo": "30001999", "movNm": "듄-파트 3", "siteNo": "0013",
            "siteNm": "CGV 용산아이파크몰"}


class FakeCGV:
    def __init__(self):
        self.days = {}  # ymd -> list of raw rows
        self.calls = []
        self.error = None

    def __call__(self, site, mov, ymd):
        self.calls.append(ymd)
        if self.error:
            raise self.error
        return [ca.normalize_row(r) for r in self.days.get(ymd, [])]


class FakeNotifier:
    def __init__(self):
        self.sent = []

    def send(self, title, body, link=None, urgent=True):
        self.sent.append((title, body, link))


CFG = {
    "targets": [{"label": "듄3 용아맥", "movNo": "30001999", "siteNo": "0013", "screen_match": "IMAX",
                 "days_ahead": 21, "lookahead_pad": 3}],
    "request_gap_seconds": 0,
    "full_scan_every_n_cycles": 10,
    "alert_after_consecutive_failures": 2,
    "notify": {"seats_freed_when_prev_at_or_below": 10, "seats_freed_cooldown_seconds": 600},
}


class WatcherTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.cgv = FakeCGV()
        self.notes = FakeNotifier()
        self.w = ca.Watcher(json.loads(json.dumps(CFG)), self.notes, fetch=self.cgv, sleep=lambda s: None,
                            state_path=os.path.join(self.tmp.name, "state.json"),
                            opens_path=os.path.join(self.tmp.name, "opens.csv"))
        self._quiet = redirect_stdout(StringIO())
        self._quiet.__enter__()
        ca.BASE_DIR = self.tmp.name  # alert.log 를 임시 폴더로

    def tearDown(self):
        self._quiet.__exit__(None, None, None)
        self.tmp.cleanup()

    def test_first_run_is_baseline_only(self):
        self.cgv.days["20261222"] = [raw("20261222", "0700", 263)]
        self.assertTrue(self.w.run_cycle(NOW))
        self.assertEqual(self.notes.sent, [])

    def test_new_showtime_notifies_with_link_and_is_recorded(self):
        self.w.run_cycle(NOW)  # 기준선 (아무 회차 없음)
        self.cgv.days["20261222"] = [raw("20261222", "2530", 261), raw("20261222", "0700", 263)]
        self.w.run_cycle(NOW)
        self.assertEqual(len(self.notes.sent), 1)
        title, body, link = self.notes.sent[0]
        self.assertIn("예매 오픈", title)
        self.assertIn("12/22(화): 07:00(잔여 263), 25:30(잔여 261)", body)
        self.assertIn("movNo=30001999", link)
        self.assertIn("scnYmd=20261222", link)
        with open(os.path.join(self.tmp.name, "opens.csv"), encoding="utf-8-sig") as f:
            self.assertEqual(len(f.read().strip().splitlines()), 3)  # 헤더 + 2회차

    def test_same_showtimes_do_not_notify_again(self):
        self.w.run_cycle(NOW)
        self.cgv.days["20261222"] = [raw("20261222", "0700", 263)]
        self.w.run_cycle(NOW)
        self.w.run_cycle(NOW)
        self.assertEqual(len(self.notes.sent), 1)

    def test_non_imax_rows_are_ignored(self):
        self.w.run_cycle(NOW)
        self.cgv.days["20261222"] = [raw("20261222", "0900", 100, screen="2관", fmt="2D", scns="002")]
        self.w.run_cycle(NOW)
        self.assertEqual(self.notes.sent, [])

    def test_seats_freed_only_when_nearly_sold_out_and_respects_cooldown(self):
        self.cgv.days["20261222"] = [raw("20261222", "1310", 3), raw("20261222", "0700", 200)]
        self.w.run_cycle(NOW)
        self.cgv.days["20261222"] = [raw("20261222", "1310", 5), raw("20261222", "0700", 220)]
        self.w.run_cycle(NOW)
        self.assertEqual(len(self.notes.sent), 1)
        self.assertIn("잔여 3 → 5", self.notes.sent[0][1])
        # 쿨다운 안에서는 다시 안 보냄 (이전 잔여 5 → 7)
        self.cgv.days["20261222"] = [raw("20261222", "1310", 7), raw("20261222", "0700", 220)]
        self.w.run_cycle(NOW)
        self.assertEqual(len(self.notes.sent), 1)

    def test_blocked_alerts_once_after_threshold_then_recovery(self):
        self.w.run_cycle(NOW)
        self.cgv.error = ca.Blocked("HTTP 403")
        self.assertFalse(self.w.run_cycle(NOW))
        self.assertEqual(self.notes.sent, [])
        self.w.run_cycle(NOW)
        self.w.run_cycle(NOW)
        self.assertEqual(len(self.notes.sent), 1)
        self.assertIn("오류", self.notes.sent[0][0])
        self.cgv.error = None
        self.assertTrue(self.w.run_cycle(NOW))
        self.assertIn("복구", self.notes.sent[-1][0])

    def test_failed_fetch_does_not_cause_false_new_alerts(self):
        self.cgv.days["20261222"] = [raw("20261222", "0700", 263)]
        self.w.run_cycle(NOW)
        self.cgv.error = ca.FetchError("timeout")
        self.w.run_cycle(NOW)
        self.cgv.error = None
        self.w.run_cycle(NOW)
        self.assertEqual([n for n in self.notes.sent if "오픈" in n[0]], [])

    def test_state_survives_restart(self):
        self.cgv.days["20261222"] = [raw("20261222", "0700", 263)]
        self.w.run_cycle(NOW)
        w2 = ca.Watcher(CFG, self.notes, fetch=self.cgv, sleep=lambda s: None,
                        state_path=self.w.state_path, opens_path=self.w.opens_path)
        w2.run_cycle(NOW)
        self.assertEqual(self.notes.sent, [])


class HelperTest(unittest.TestCase):
    def test_parse_blocked_html(self):
        with self.assertRaises(ca.Blocked):
            ca.parse_payload("<!DOCTYPE html><html><body>cloudflare</body></html>")

    def test_parse_error_status(self):
        with self.assertRaises(ca.FetchError):
            ca.parse_payload(json.dumps({"statusCode": 500, "statusMessage": "x"}))

    def test_parse_ok(self):
        rows = ca.parse_payload(json.dumps({"statusCode": 0, "data": [raw("20261222", "0700", 263)]}))
        self.assertEqual(rows[0]["free"], 263)
        self.assertEqual(rows[0]["total"], 624)

    def test_pick_dates_incremental(self):
        known = {"20261216", "20261222"}
        days = ca.pick_dates(known, date(2026, 12, 2), 30, 3, full_scan=False)
        self.assertEqual(days, ["20261202", "20261216", "20261222", "20261223", "20261224", "20261225"])

    def test_pick_dates_full(self):
        self.assertEqual(len(ca.pick_dates(set(), date(2026, 12, 2), 21, 3, full_scan=False)), 21)

    def test_hhmm(self):
        self.assertEqual(ca.hhmm("2530"), "25:30")


if __name__ == "__main__":
    unittest.main()
