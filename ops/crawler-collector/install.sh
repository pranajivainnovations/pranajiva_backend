#!/bin/sh
# Installs the crawler collector (see README.md). Run on the server as: sudo sh install.sh
# Idempotent. It does NOT enable the hourly timer — that is a separate step after a first manual run.
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)

# A system user with no login and no home, whose only extra right is reading logs (group adm).
id pjcrawl >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin pjcrawl
usermod -a -G adm pjcrawl

install -d -o pjcrawl -g pjcrawl -m 700 /var/lib/pj-crawlers
install -d -o root -g root -m 755 /usr/local/lib/pj-crawlers
install -d -o root -g pjcrawl -m 750 /etc/pj-crawlers
install -o root -g root -m 755 "$HERE/collector.py" /usr/local/lib/pj-crawlers/collector.py

# The existing OPS service key, copied straight from the backend's env file into the collector's,
# readable only by root and pjcrawl. Never printed.
KEY=$(grep -m1 '^OPS_SERVICE_KEY=' /home/ubuntu/pranajiva/.env | cut -d= -f2- | sed 's/^"//; s/"$//')
[ -n "$KEY" ] || { echo "OPS_SERVICE_KEY not found in /home/ubuntu/pranajiva/.env" >&2; exit 1; }
umask 027
{
  echo "PJ_BACKEND_URL=http://127.0.0.1:9001"
  echo "PJ_SITE_SLUG=pranajiva"
  echo "PJ_OPS_SERVICE_KEY=$KEY"
} > /etc/pj-crawlers/collector.env
chown root:pjcrawl /etc/pj-crawlers/collector.env
chmod 640 /etc/pj-crawlers/collector.env
unset KEY

install -o root -g root -m 644 "$HERE/pj-crawlers.service" /etc/systemd/system/pj-crawlers.service
install -o root -g root -m 644 "$HERE/pj-crawlers.timer" /etc/systemd/system/pj-crawlers.timer
systemctl daemon-reload
echo "Installed. Not enabled. First run: sudo systemctl start pj-crawlers.service"
