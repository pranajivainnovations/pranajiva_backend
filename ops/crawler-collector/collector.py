#!/usr/bin/env python3
"""
PranaJiva AI-crawler collector (Sprint 3E) — FOR REVIEW, NOT INSTALLED.

Reads the server's nginx access log read-only, keeps only lines from known AI and search crawlers,
and turns them into daily counts:

    (UTC date, crawler family, category, verification, path, status class) -> count, last seen

Privacy, by construction:
  * The client IP is used only to verify a crawler's identity (published IP ranges or reverse DNS
    with forward confirmation) and is discarded in the same loop iteration; it is never written to
    disk or sent anywhere.
  * Query strings, fragments, referrers, cookies and request bodies are never read into output.
  * Human traffic (any user agent not in CRAWLERS) is skipped without being parsed further.
  * Private areas (/account, /cart, /checkout, /api, /admin, /login, /_next ...) are dropped; asset
    files are counted under "(asset)"; anything not shaped like a public page path becomes "(other)".
    The backend then keeps a path only if it is in the site's public page inventory.

Never: changes nginx, robots.txt or crawler access; deletes or rotates logs; writes outside its own
state directory; sends anything in --dry-run.

Exactly once: a cursor (inode + byte offset) is kept in the state file. After logrotate the previous
file (access.log.1) is finished from the saved offset before the new file is read, so rotation and
restarts neither skip nor double-count. Each upload carries a batch id derived from (inode, start
offset, end offset); the backend ignores a batch it already has.

Usage:
    collector.py --dry-run                     # print what would be sent; send nothing
    collector.py --send                        # upload to the backend (needs the env file)
Options: --log /var/log/nginx/access.log  --state /var/lib/pj-crawlers/state.json
"""
from __future__ import annotations

import argparse
import hashlib
import ipaddress
import json
import os
import re
import socket
import sys
import time
import urllib.request
from collections import defaultdict
from datetime import datetime, timezone

COLLECTOR_VERSION = "crawlers-v1"

# family, category, user-agent pattern, verification method.
#   category: search = search/answer index crawler; user = fetch on behalf of a person's question;
#             training = model-training crawler; classic = traditional search engine crawler.
#   method:   ("ranges", [urls]) published IP list; ("rdns", [suffixes]) reverse DNS + forward confirm;
#             None = the operator publishes no verification method -> always "unverifiable".
CRAWLERS = [
    ("OAI-SearchBot", "search", r"OAI-SearchBot", ("ranges", ["https://openai.com/searchbot.json"])),
    ("ChatGPT-User", "user", r"ChatGPT-User", ("ranges", ["https://openai.com/chatgpt-user.json"])),
    ("GPTBot", "training", r"GPTBot", ("ranges", ["https://openai.com/gptbot.json"])),
    ("PerplexityBot", "search", r"PerplexityBot", ("ranges", ["https://www.perplexity.ai/perplexitybot.json"])),
    ("Perplexity-User", "user", r"Perplexity-User", ("ranges", ["https://www.perplexity.ai/perplexity-user.json"])),
    ("Claude-SearchBot", "search", r"Claude-SearchBot", None),
    ("Claude-User", "user", r"Claude-User", None),
    ("ClaudeBot", "training", r"ClaudeBot", None),
    ("Google-CloudVertexBot", "search", r"Google-CloudVertexBot", ("rdns", [".google.com", ".googlebot.com"])),
    ("Googlebot", "classic", r"Googlebot", ("rdns", [".googlebot.com", ".google.com"])),
    ("bingbot", "classic", r"bingbot", ("rdns", [".search.msn.com"])),
    ("Applebot-Extended", "training", r"Applebot-Extended", ("rdns", [".applebot.apple.com"])),
    ("Applebot", "classic", r"Applebot", ("rdns", [".applebot.apple.com"])),
    ("meta-externalagent", "training", r"meta-externalagent", None),
    ("Meta-ExternalFetcher", "user", r"meta-externalfetcher", None),
    ("Amazonbot", "search", r"Amazonbot", ("rdns", [".crawl.amazonbot.amazon"])),
    ("CCBot", "training", r"CCBot", None),
    ("Bytespider", "training", r"Bytespider", None),
    ("DuckAssistBot", "user", r"DuckAssistBot", None),
    ("MistralAI-User", "user", r"MistralAI-User", None),
]
COMPILED = [(f, c, re.compile(p, re.I), m) for f, c, p, m in CRAWLERS]

# nginx "combined": $remote_addr - $remote_user [$time_local] "$request" $status $bytes "$referer" "$ua"
# nginx "combined", optionally followed by "$host" (log_format combined_host — the approved change).
LINE = re.compile(r'^(\S+) \S+ \S+ \[([^\]]+)\] "(?:[A-Z]+) ([^ "]*)[^"]*" (\d{3}) \S+ "[^"]*" "([^"]*)"(?: "([^"]*)")?')
DEFAULT_HOSTS = ("pranajiva.in", "www.pranajiva.in")
PRIVATE = re.compile(r"^/(account|cart|checkout|api|admin|login|logout|auth|_next|store|ops|hooks|uploads/private)(/|$)", re.I)
ASSET = re.compile(r"\.(js|css|map|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|mp4|webm|pdf|txt|xml|json)$", re.I)
PUBLIC_PATH = re.compile(r"^/[a-z0-9/_\-.%]{0,200}$", re.I)


def path_of(target: str) -> str:
    p = target.split("?", 1)[0].split("#", 1)[0] or "/"
    if PRIVATE.search(p):
        return ""  # dropped entirely
    if p in ("/robots.txt", "/sitemap.xml", "/llms.txt"):
        return p  # worth seeing on their own
    if ASSET.search(p):
        return "(asset)"
    if not PUBLIC_PATH.match(p):
        return "(other)"
    return p.rstrip("/") or "/"


def status_class(s: str) -> str:
    return f"{s[0]}xx"


class Verifier:
    """Decides verified / unverified / unverifiable for one (family, ip) — without keeping the ip."""

    def __init__(self, cache_dir: str, fetch_lists: bool):
        self.cache_dir = cache_dir
        self.fetch_lists = fetch_lists
        self.ranges: dict[str, list] = {}
        self.rdns_memo: dict[tuple, str] = {}

    def _ranges(self, url: str) -> list:
        if url in self.ranges:
            return self.ranges[url]
        path = os.path.join(self.cache_dir, hashlib.sha256(url.encode()).hexdigest()[:16] + ".json")
        data = None
        fresh = os.path.exists(path) and time.time() - os.path.getmtime(path) < 86400
        if self.fetch_lists and not fresh:
            try:
                with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "pranajiva-crawler-collector"}), timeout=10) as r:
                    data = json.loads(r.read().decode())
                with open(path, "w") as f:
                    json.dump(data, f)
            except Exception:
                data = None
        if data is None and os.path.exists(path):
            with open(path) as f:
                data = json.load(f)
        nets = []
        for p in (data or {}).get("prefixes", []):
            v = p.get("ipv4Prefix") or p.get("ipv6Prefix")
            if v:
                nets.append(ipaddress.ip_network(v, strict=False))
        self.ranges[url] = nets
        return nets

    def check(self, family: str, method, ip: str) -> str:
        if method is None:
            return "unverifiable"
        kind, refs = method
        try:
            addr = ipaddress.ip_address(ip)
        except ValueError:
            return "unverified"
        if kind == "ranges":
            nets = [n for u in refs for n in self._ranges(u)]
            if not nets:
                return "unverifiable"  # list not available: say so, never guess
            # Not in today's published list: a failed check, not proof of spoofing (the list may have changed).
            return "verified" if any(addr in n for n in nets) else "not_in_list"
        key = (family, ip)
        if key not in self.rdns_memo:  # memo lives only for this run, in memory
            try:
                host = socket.gethostbyaddr(ip)[0].lower()
                ok = any(host.endswith(s) for s in refs) and ip in socket.gethostbyname_ex(host)[2]
                # Reverse DNS answered and does not lead back to the operator: confirmed spoofing.
                self.rdns_memo[key] = "verified" if ok else "spoofed"
            except Exception:
                self.rdns_memo[key] = "unverified"  # the lookup itself failed: no conclusion
        return self.rdns_memo[key]


def classify(ua: str):
    for family, category, rx, method in COMPILED:
        if rx.search(ua):
            return family, category, method
    return None


def read_from(path: str, offset: int):
    with open(path, "rb") as f:
        f.seek(offset)
        for raw in f:
            if not raw.endswith(b"\n"):
                return  # nginx is still writing this line: read it whole next time
            offset += len(raw)
            yield raw.decode("utf-8", "replace"), offset


def load_state(path: str) -> dict:
    try:
        with open(path) as f:
            return json.load(f)
    except FileNotFoundError:
        return {}


def save_state(path: str, state: dict) -> None:
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(state, f)
    os.replace(tmp, path)


def collect(log: str, state: dict, verifier: Verifier, hosts=DEFAULT_HOSTS):
    """Aggregates since the cursor; returns (batches, new_state, stats)."""
    sources = []
    cur = os.stat(log)
    if state.get("inode") and state["inode"] != cur.st_ino:
        rotated = log + ".1"
        if os.path.exists(rotated) and os.stat(rotated).st_ino == state["inode"]:
            sources.append((rotated, state["inode"], state.get("offset", 0)))
        state = {}
    start = state.get("offset", 0) if state.get("inode") == cur.st_ino else 0
    if start > cur.st_size:  # truncated in place: start again from the top
        start = 0
    sources.append((log, cur.st_ino, start))

    batches, stats = [], {"lines": 0, "unparsed": 0, "crawler_lines": 0, "dropped_private": 0, "other_host": 0, "no_host": 0}
    end_state = {}
    for path, inode, begin in sources:
        agg = defaultdict(lambda: {"count": 0, "last": None})
        end = begin
        for line, end in read_from(path, begin):
            stats["lines"] += 1
            m = LINE.match(line)
            if not m:
                stats["unparsed"] += 1
                continue
            ip, when, target, status, ua, host = m.groups()
            hit = classify(ua)
            if not hit:
                continue  # human or unknown agent: nothing kept
            family, category, method = hit
            if host is None:
                stats["no_host"] += 1  # written before the host field was added: the site is unknown, so it is not counted
                continue
            if host.lower().split(":")[0] not in hosts:
                stats["other_host"] += 1  # OPS, API, baker portal …: not this site
                continue
            stats["crawler_lines"] += 1
            p = path_of(target)
            if not p:
                stats["dropped_private"] += 1
                continue
            verification = verifier.check(family, method, ip)
            ip = None  # discarded here; never stored
            ts = datetime.strptime(when, "%d/%b/%Y:%H:%M:%S %z").astimezone(timezone.utc)
            k = (ts.strftime("%Y-%m-%d"), family, category, verification, p, status_class(status))
            agg[k]["count"] += 1
            iso = ts.strftime("%Y-%m-%dT%H:%M:%SZ")
            if not agg[k]["last"] or iso > agg[k]["last"]:
                agg[k]["last"] = iso
        rows = [
            {"date": d, "family": f, "category": c, "verification": v, "path": p, "status": s, "count": a["count"], "lastSeen": a["last"]}
            for (d, f, c, v, p, s), a in sorted(agg.items())
        ]
        batch_id = hashlib.sha256(f"{inode}:{begin}:{end}".encode()).hexdigest()
        if end > begin:
            batches.append({"batchId": batch_id, "from": begin, "to": end, "rows": rows})
        if path == log:
            end_state = {"inode": inode, "offset": end}
    return batches, end_state, stats


def send(batches: list, stats: dict, env: dict) -> None:
    url = env["PJ_BACKEND_URL"].rstrip("/") + "/ops/seo"
    for b in batches:
        body = json.dumps({"action": "crawler_ingest", "site": env.get("PJ_SITE_SLUG", "pranajiva"), "collector": COLLECTOR_VERSION, "batch": b, "stats": stats}).encode()
        req = urllib.request.Request(url, data=body, method="POST", headers={"content-type": "application/json", "x-ops-service-key": env["PJ_OPS_SERVICE_KEY"]})
        with urllib.request.urlopen(req, timeout=30) as r:
            if r.status >= 300:
                raise RuntimeError(f"backend answered {r.status}")


def read_env(path: str) -> dict:
    out = {}
    with open(path) as f:
        for line in f:
            if "=" in line and not line.lstrip().startswith("#"):
                k, v = line.strip().split("=", 1)
                out[k] = v.strip().strip('"')
    return out


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[1])
    ap.add_argument("--log", default="/var/log/nginx/access.log")
    ap.add_argument("--state", default="/var/lib/pj-crawlers/state.json")
    ap.add_argument("--env", default="/etc/pj-crawlers/collector.env")
    mode = ap.add_mutually_exclusive_group(required=True)
    mode.add_argument("--dry-run", action="store_true", help="print the aggregates; send nothing; do not move the cursor")
    mode.add_argument("--send", action="store_true")
    ap.add_argument("--no-fetch-lists", action="store_true", help="use cached IP lists only")
    a = ap.parse_args()

    state_dir = os.path.dirname(a.state)
    os.makedirs(state_dir, exist_ok=True)
    verifier = Verifier(state_dir, fetch_lists=not a.no_fetch_lists)
    batches, new_state, stats = collect(a.log, load_state(a.state), verifier)
    if a.dry_run:
        print(json.dumps({"collector": COLLECTOR_VERSION, "stats": stats, "batches": batches}, indent=1))
        return 0
    send(batches, stats, read_env(a.env))
    save_state(a.state, new_state)  # only after the backend accepted every batch
    return 0


if __name__ == "__main__":
    sys.exit(main())
