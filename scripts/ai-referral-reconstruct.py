#!/usr/bin/env python3
"""
AI-assistant referral counts reconstructed from the nginx access logs, for preservation before the
logs roll off (14 days). Sprint 7B-B, owner-approved 8 Dec 2026.

Output (stdout, JSON): one row per IST day x assistant x landing path x evidence, with COUNTS ONLY.
Nothing that identifies a visitor leaves this script: IP addresses and user agents are read only to
drop bots and to de-duplicate repeat loads of the same page by the same client within one hour, using
an in-memory key that is discarded when the script ends. No IP, hash, user agent or full referrer URL
is printed or stored.

  landings          page loads of pranajiva.in from an AI assistant (referrer host or utm_source),
                    one per client per path per hour
  browser_loads     of those, loads followed within 5 minutes by the page's script/style requests from
                    the same client — i.e. a real browser rendered it, not a link-preview fetch

Usage (on the server, as root):  python3 ai-referral-reconstruct.py 2026-12-05 2026-12-08
"""
import collections
import datetime as dt
import glob
import gzip
import json
import re
import sys

RULES_VERSION = "ai-recon-v1"
# Exact hosts, same list as backend services/seo/business.ts AI_SOURCES (ai-sources-v1).
AI_SOURCES = {
    "chatgpt.com": "ChatGPT", "chat.openai.com": "ChatGPT", "openai.com": "ChatGPT",
    "gemini.google.com": "Gemini", "bard.google.com": "Gemini",
    "perplexity.ai": "Perplexity", "www.perplexity.ai": "Perplexity",
    "copilot.microsoft.com": "Copilot", "claude.ai": "Claude",
    "chat.deepseek.com": "DeepSeek", "meta.ai": "Meta AI", "www.meta.ai": "Meta AI",
}
LINE = re.compile(r'^(\S+) - \S+ \[(\d+/\w+/\d+:\d+:\d+:\d+) \+0000\] "(\w+) (\S+) [^"]*" (\d+) \d+ "([^"]*)" "([^"]*)"(?: "([^"]*)")?')
BOT = re.compile(r'bot|crawl|spider|slurp|preview|headless|lighthouse|python|curl|wget|axios|node|Google-|APIs-Google', re.I)
STATIC = re.compile(r'^/(_next|api|images?|fonts?|icons?|static|store|admin|ops|hooks|auth|app)(/|$)|\.[a-z0-9]{2,5}$|^/(icon|apple-icon)', re.I)
INTERNAL = re.compile(r'[?&](pj_internal|pj_measure_test)=')
IST = dt.timedelta(hours=5, minutes=30)


def ref_host(ref):
    m = re.match(r'^https?://([^/:?#]+)', ref or '')
    return m.group(1).lower() if m else None


def main(first, last):
    d0, d1 = dt.date.fromisoformat(first), dt.date.fromisoformat(last)
    span = [None, None]
    assets = collections.defaultdict(list)
    candidates = []
    for f in glob.glob('/var/log/nginx/access.log*'):
        op = gzip.open if f.endswith('.gz') else open
        with op(f, 'rt', errors='replace') as fh:
            for line in fh:
                m = LINE.match(line)
                if not m:
                    continue
                ip, ts, meth, path, status, ref, ua, host = m.groups()
                if host and host not in ('pranajiva.in', 'www.pranajiva.in'):
                    continue
                t = dt.datetime.strptime(ts, '%d/%b/%Y:%H:%M:%S')
                span[0] = t if span[0] is None or t < span[0] else span[0]
                span[1] = t if span[1] is None or t > span[1] else span[1]
                client = (ip, ua)
                if path.startswith('/_next/static'):
                    assets[client].append(t)
                    continue
                p = path.split('?')[0]
                if meth != 'GET' or STATIC.search(p) or '_rsc=' in path or BOT.search(ua) or status == '404':
                    continue
                if INTERNAL.search(path):
                    continue
                day = (t + IST).date()
                if not (d0 <= day <= d1):
                    continue
                rh = ref_host(ref)
                by_ref = AI_SOURCES.get(rh) if rh else None
                um = re.search(r'[?&]utm_source=([^&#]+)', path)
                by_utm = AI_SOURCES.get(um.group(1).lower()) if um else None
                provider = by_ref or by_utm
                if not provider:
                    continue
                evidence = 'both' if by_ref and by_utm else ('referrer' if by_ref else 'utm')
                candidates.append((t, client, day, provider, p[:200], evidence))

    seen, rows = set(), collections.defaultdict(lambda: [0, 0])
    for t, client, day, provider, p, evidence in sorted(candidates):
        key = (client, p, t.strftime('%Y%m%d%H'))
        if key in seen:
            continue
        seen.add(key)
        r = rows[(day.isoformat(), provider, p, evidence)]
        r[0] += 1
        if any(0 <= (a - t).total_seconds() <= 300 for a in assets[client]):
            r[1] += 1

    # A day is complete only if the logs cover all of it (IST midnight to midnight).
    def complete(day):
        start = dt.datetime.combine(dt.date.fromisoformat(day), dt.time()) - IST
        return span[0] is not None and span[0] <= start and span[1] >= start + dt.timedelta(days=1)

    out = {
        'rules_version': RULES_VERSION,
        'log_span_utc': [span[0].isoformat() + 'Z' if span[0] else None, span[1].isoformat() + 'Z' if span[1] else None],
        'rows': [
            {'day_ist': k[0], 'ai_provider': k[1], 'landing_path': k[2], 'evidence': k[3],
             'landings': v[0], 'browser_loads': v[1], 'complete_day': complete(k[0])}
            for k, v in sorted(rows.items())
        ],
    }
    json.dump(out, sys.stdout, indent=1)


if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2])
