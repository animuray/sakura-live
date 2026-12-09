#!/usr/bin/env bash
# Обновление до последней версии из git: sudo bash deploy/update.sh
set -euo pipefail

if [[ $EUID -ne 0 ]]; then
  echo "Запустите через sudo"
  exit 1
fi

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$APP_DIR"

git pull --ff-only
/usr/local/bin/yt-dlp -U || true
systemctl restart twitch-music
sleep 2
systemctl is-active --quiet twitch-music && echo "Обновлено, служба работает" || {
  echo "Служба не запустилась, смотрите: journalctl -u twitch-music -n 50"
  exit 1
}
