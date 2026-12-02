"""Tests for collector.py — synthetic log lines only; no network (IP lists and DNS are faked)."""
import json
import os
import socket
import tempfile
import unittest

import collector as c

GPT_IP = "20.171.207.10"
FAKE_IP = "203.0.113.9"
GOOGLE_IP = "66.249.66.1"


def line(ip, path, ua, status="200", when="02/Dec/2026:10:00:00 +0000", host="pranajiva.in"):
    tail = f' "{host}"' if host is not None else ""
    return f'{ip} - - [{when}] "GET {path} HTTP/1.1" {status} 512 "https://ref.example/x?email=a@b.c" "{ua}"{tail}\n'


class CollectorTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.log = os.path.join(self.dir, "access.log")
        self.verifier = c.Verifier(self.dir, fetch_lists=False)
        self.verifier.ranges["https://openai.com/gptbot.json"] = [c.ipaddress.ip_network("20.171.207.0/24")]
        self.verifier.ranges["https://openai.com/searchbot.json"] = []
        self._dns = (socket.gethostbyaddr, socket.gethostbyname_ex)

        def rdns(ip):
            if ip == GOOGLE_IP:
                return ("crawl-66-249-66-1.googlebot.com", [], [ip])
            if ip == "198.51.100.77":
                raise socket.herror("lookup failed")
            return ("evil.example", [], [ip])

        socket.gethostbyaddr = rdns
        socket.gethostbyname_ex = lambda host: (host, [], [GOOGLE_IP] if host.endswith("googlebot.com") else ["198.51.100.1"])

    def tearDown(self):
        socket.gethostbyaddr, socket.gethostbyname_ex = self._dns

    def write(self, text, mode="a"):
        with open(self.log, mode, newline="\n") as f:
            f.write(text)

    def test_counts_crawlers_only_without_ips_queries_or_private_paths(self):
        self.write(
            line(GPT_IP, "/knowledge/amla-ginger-herbal-tea?utm=x&email=a@b.c", "Mozilla/5.0 (compatible; GPTBot/1.2)")
            + line(GPT_IP, "/knowledge/amla-ginger-herbal-tea", "GPTBot/1.2")
            + line(FAKE_IP, "/about", "GPTBot/1.2")
            + line("192.0.2.7", "/about", "Mozilla/5.0 (Windows NT 10.0) Chrome/120")
            + line(GPT_IP, "/checkout/pay", "GPTBot/1.2")
            + line(GOOGLE_IP, "/_next/static/x.js", "Googlebot/2.1")
            + line(GOOGLE_IP, "/robots.txt", "Googlebot/2.1", status="304")
            + line(FAKE_IP, "/", "Mozilla/5.0 (compatible; Googlebot/2.1)")
            + line("198.51.100.77", "/", "bingbot/2.0")
            + line(FAKE_IP, "/", "OAI-SearchBot/1.0")
            + line(FAKE_IP, "/", "ClaudeBot/1.0")
            + "garbage line\n"
        )
        batches, state, stats = c.collect(self.log, {}, self.verifier)
        rows = {(r["family"], r["verification"], r["path"], r["status"]): r["count"] for r in batches[0]["rows"]}
        self.assertEqual(
            rows,
            {
                ("GPTBot", "verified", "/knowledge/amla-ginger-herbal-tea", "2xx"): 2,
                ("GPTBot", "not_in_list", "/about", "2xx"): 1,  # a failed check, not proof of spoofing
                ("Googlebot", "verified", "/robots.txt", "3xx"): 1,
                ("Googlebot", "spoofed", "/", "2xx"): 1,  # reverse DNS confirms it is not Google
                ("bingbot", "unverified", "/", "2xx"): 1,  # the lookup failed: no conclusion
                ("OAI-SearchBot", "unverifiable", "/", "2xx"): 1,
                ("ClaudeBot", "unverifiable", "/", "2xx"): 1,
            },
        )
        self.assertEqual(stats, {"lines": 12, "unparsed": 1, "crawler_lines": 10, "dropped_private": 2, "other_host": 0, "no_host": 0})
        out = json.dumps(batches)
        for secret in (GPT_IP, FAKE_IP, GOOGLE_IP, "192.0.2.7", "198.51.100.77", "email", "utm", "ref.example", "Chrome"):
            self.assertNotIn(secret, out)
        self.assertEqual(state["offset"], os.path.getsize(self.log))

    def test_host_field_keeps_this_site_only_and_lines_without_it_are_not_counted(self):
        self.write(
            line(GPT_IP, "/", "GPTBot")
            + line(GPT_IP, "/about", "GPTBot", host="www.pranajiva.in")
            + line(GPT_IP, "/", "GPTBot", host="ops.pranajiva.in")
            + line(GPT_IP, "/", "GPTBot", host="api.pranajiva.in")
            + line(GPT_IP, "/old", "GPTBot", host=None)
        )
        batches, _, stats = c.collect(self.log, {}, self.verifier)
        self.assertEqual(sorted(r["path"] for r in batches[0]["rows"]), ["/", "/about"])
        self.assertEqual((stats["other_host"], stats["no_host"], stats["crawler_lines"]), (2, 1, 2))

    def test_a_half_written_last_line_is_read_whole_next_time(self):
        full = line(GPT_IP, "/a", "GPTBot")
        self.write(full + full[:30])
        b1, s1, _ = c.collect(self.log, {}, self.verifier)
        self.assertEqual(s1["offset"], len(full))
        self.write(full[30:])
        b2, _, _ = c.collect(self.log, s1, self.verifier)
        self.assertEqual([r["count"] for b in b1 + b2 for r in b["rows"]], [1, 1])

    def test_resumes_from_cursor_and_survives_rotation_without_double_counting(self):
        self.write(line(GPT_IP, "/a", "GPTBot"))
        b1, s1, _ = c.collect(self.log, {}, self.verifier)
        self.write(line(GPT_IP, "/b", "GPTBot"))  # written before rotation, not yet read
        os.replace(self.log, self.log + ".1")  # logrotate
        self.write(line(GPT_IP, "/c", "GPTBot"), mode="w")
        b2, s2, _ = c.collect(self.log, s1, self.verifier)
        paths = [r["path"] for b in b2 for r in b["rows"]]
        self.assertEqual(paths, ["/b", "/c"])
        b3, _, _ = c.collect(self.log, s2, self.verifier)
        self.assertEqual(b3, [])
        ids = {b["batchId"] for b in b1 + b2}
        self.assertEqual(len(ids), 3)


if __name__ == "__main__":
    unittest.main()
