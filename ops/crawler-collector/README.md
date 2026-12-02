# AI crawler collector (Sprint 3E) — for review, not installed

Counts visits by AI and search crawlers to pranajiva.in from the server's nginx access log. It shows
**visits only**. A visit is never treated as, or linked to, an AI citation; citations come from GEO
answers and stay separate.

## What it does

- **Read-only:** it reads `/var/log/nginx/access.log`, and after a log rotation it finishes `access.log.1`.
- **What it keeps:** it ignores every line whose user agent isn't a known crawler (`CRAWLERS` in
  `collector.py`). Human traffic is never kept.
- **What it records:** for crawler lines, daily counts per crawler, page path and status class (2xx,
  3xx, 4xx, 5xx), plus the last-seen time.
- **Verification:** each visit is checked against the operator's published IP list (OpenAI,
  Perplexity) or by reverse DNS with forward confirmation (Google, Bing, Apple, Amazon).
  - Each visit is labelled `verified`, `spoofed`, `unverified` (the lookup failed) or `unverifiable`.
  - `unverifiable` means the operator publishes no way to verify, as with Anthropic, Common Crawl, Bytespider and Meta.
  - A user agent alone is never treated as proof.
- **Upload:** daily counts are sent to the backend (`/ops/seo`, action `crawler_ingest`, existing
  service key). Each batch has an id, so a resend is ignored.

## What it never does

- Store or send IP addresses, query strings, referrers, cookies or request bodies.
- Read private areas (`/account`, `/cart`, `/checkout`, `/api`, `/admin`, `/login`, `/_next` and
  similar); these lines are dropped and only counted in `stats.dropped_private`.
- Change nginx, robots.txt, crawler access, logrotate, or any log file.
- Run in the background: nothing is installed until the owner approves.

## Known limits (decide before activation)

1. **One log for every site on the server.** nginx writes pranajiva.in, api.pranajiva.in and
   ops.pranajiva.in to one log, in the default format, which has no host field. The backend counts a
   path only if it is in pranajiva.in's page inventory (anything else becomes `(other)`), but `/`
   can't be told apart between the three sites.
   - **Optional fix (owner's decision, not made here):** add `$host` to the log format.
2. **Anthropic and some others publish no IP list**, so their visits are always `unverifiable`.
3. **Real-time crawler fetches only:** `ChatGPT-User`, `Claude-User` and `Perplexity-User` are fetches
   while a person asks a question. A crawl alone doesn't mean an answer cited the page.

4. **Verification uses today's published IP lists.** Visits from before a list changed may be marked
   `spoofed` when they were genuine. In hourly operation that window is about an hour. In the first
   dry run, 9 of yesterday's ChatGPT-User visits came out as `spoofed`; today's were 8 `verified` and
   2 `spoofed`.

## nginx: record the site name (approved 2 Dec 2026; prepared, not applied)

One line in `/etc/nginx/nginx.conf` (http block, line 40) becomes two. Every existing field stays
where it is; only `"$host"` is appended at the end.

```nginx
log_format combined_host '$remote_addr - $remote_user [$time_local] "$request" $status $body_bytes_sent "$http_referer" "$http_user_agent" "$host"';
access_log /var/log/nginx/access.log combined_host;
```

**Validation:** done on 2 Dec 2026 against a copy, with `sudo nginx -t -c /tmp/nginx-candidate.conf`:
syntax ok, test successful. The live file is unchanged (md5 e5398edc0b51497dba606859fb13a86e).
Nothing else on the server reads this log (no fail2ban, no log analyser), and logrotate is unaffected.

**To apply:**

```bash
sudo cp /etc/nginx/nginx.conf /etc/nginx/nginx.conf.bak-$(date -u +%Y%m%dT%H%M%SZ)
sudo sed -i '40s#.*#\tlog_format combined_host '\''$remote_addr - $remote_user [$time_local] "$request" $status $body_bytes_sent "$http_referer" "$http_user_agent" "$host"'\'';\n\taccess_log /var/log/nginx/access.log combined_host;#' /etc/nginx/nginx.conf
sudo nginx -t && sudo systemctl reload nginx       # reload only if the test passes
```

A reload is graceful: open connections finish, and nothing restarts. **To undo:** restore the backup,
then run `sudo nginx -t && sudo systemctl reload nginx`. The collector reads both line shapes. Lines
with a host are kept only for pranajiva.in and www.pranajiva.in; OPS, API and baker-portal lines are
counted only in `stats.other_host`.

## Dry run on the real logs (2 Dec 2026, read-only, nothing sent)

| | Yesterday (`access.log.1`) | Today, partial (`access.log`) |
|---|---|---|
| Lines read | 36,028 (7.1 MB) in 1.7 s, 23 MB RAM | 28,766 in 0.7 s |
| Crawler lines / dropped as private | 182 / 66 | 128 / 34 |
| Unparsed (malformed requests) | 26 | 27 |
| Most frequent | Googlebot 48, Applebot 19, bingbot 11, ChatGPT-User 9, OAI-SearchBot 8, Amazonbot 8 | Googlebot 23, Meta 16, Amazonbot 14, ChatGPT-User 10, OAI-SearchBot 9 |
| Top paths | /robots.txt 30, /shop/gift-hamper-swarn-utsav 10, / 9, /sitemap.xml 7 | /robots.txt 21, / 9, /shop/gift-hamper-swarn-utsav 6 |
| IP addresses in output | none | none |

Fake crawlers turn up every day: 2 "bingbot", 2 "OAI-SearchBot" and 2 "PerplexityBot" visits on each
log failed verification. That is why counts are shown split by verification.

## Review steps (nothing is sent)

```bash
# as the ubuntu user, which can already read the logs (adm group)
python3 collector.py --dry-run --state /tmp/pj-crawlers/state.json | head -80
```

`--dry-run` prints the counts it would send, and never moves the cursor or sends anything.

## Installation (only after approval)

```bash
sudo useradd --system --no-create-home --shell /usr/sbin/nologin --groups adm pjcrawl   # read logs, nothing else
sudo install -d -o pjcrawl -g pjcrawl -m 700 /var/lib/pj-crawlers
sudo install -d -o root -g pjcrawl -m 750 /etc/pj-crawlers
sudo install -m 755 collector.py /usr/local/lib/pj-crawlers/collector.py
sudo install -m 640 -o root -g pjcrawl /dev/stdin /etc/pj-crawlers/collector.env <<'EOF'
PJ_BACKEND_URL=https://api.pranajiva.in
PJ_SITE_SLUG=pranajiva
PJ_OPS_SERVICE_KEY=<the existing OPS service key>
EOF
sudo cp pj-crawlers.service pj-crawlers.timer /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now pj-crawlers.timer
```

The backend side (the `crawler_ingest` endpoint, a site-scoped table of daily counts, and the view
next to SEO Health → Pages) is built in the 3E increment, after this design is approved.

## Load

The collector runs once an hour and reads only the bytes added since its last run, at low priority
(`Nice=10`, `IOSchedulingClass=idle`). On the 2-core server this takes seconds per run. Reverse-DNS
results are cached in memory for that run only, and IP lists are cached on disk for one day.
