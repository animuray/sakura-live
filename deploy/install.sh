#!/usr/bin/env bash
# Установка сервиса на Ubuntu 22.04 / 24.04 (или Debian 12).
# Запуск из папки с кодом: sudo bash deploy/install.sh music.example.com
# Повторный запуск безопасен: обновит зависимости и настройки, данные не трогает.
set -euo pipefail

DOMAIN="${1:-}"
if [[ -z "$DOMAIN" ]]; then
  echo "Использование: sudo bash deploy/install.sh ваш-домен.ru"
  exit 1
fi
if [[ $EUID -ne 0 ]]; then
  echo "Запустите через sudo"
  exit 1
fi

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_USER=twitchmusic
SERVICE=twitch-music
ENV_FILE="$APP_DIR/.env"

case "$(uname -m)" in
  x86_64) YTDLP_ASSET=yt-dlp_linux; DENO_ASSET=deno-x86_64-unknown-linux-gnu.zip ;;
  aarch64) YTDLP_ASSET=yt-dlp_linux_aarch64; DENO_ASSET=deno-aarch64-unknown-linux-gnu.zip ;;
  *) echo "Архитектура $(uname -m) не поддерживается"; exit 1 ;;
esac

step() { echo -e "\n\033[1;35m==> $*\033[0m"; }
warn() { echo -e "\033[1;33m$*\033[0m"; }

# Caddy нужны порты 80 и 443 — проверяем до установки, чтобы не упасть на середине
busy="$(ss -ltnpH '( sport = :80 or sport = :443 )' | grep -v '"caddy"' || true)"
if [[ -n "$busy" ]]; then
  warn "Порты 80/443 заняты другой программой — Caddy не сможет выпустить HTTPS-сертификат:"
  echo "$busy"
  warn "Если это ненужный веб-сервер от хостинга, остановите его, например:"
  warn "  sudo systemctl disable --now nginx apache2"
  warn "и запустите установку снова."
  exit 1
fi

step "Системные пакеты"
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -y -q curl ca-certificates gnupg unzip ffmpeg debian-keyring debian-archive-keyring apt-transport-https

step "Подготовка маленького сервера"
# Подкачка страхует от нехватки памяти, когда yt-dlp и ffmpeg работают одновременно
if (( $(free -m | awk '/^Mem:/ {print $2}') < 2000 )) && [[ -z "$(swapon --show --noheadings)" ]]; then
  fallocate -l 1G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile >/dev/null
  swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
  echo "Создан файл подкачки 1 ГБ"
fi
# Системный журнал по умолчанию может занять до 10% диска — на 10 ГБ это много
mkdir -p /etc/systemd/journald.conf.d
printf '[Journal]\nSystemMaxUse=200M\n' > /etc/systemd/journald.conf.d/twitch-music.conf
systemctl restart systemd-journald

step "Node.js"
if ! command -v node >/dev/null || (( $(node -p 'process.versions.node.split(".")[0]') < 22 )); then
  curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
  apt-get install -y -q nodejs
fi
node --version

step "yt-dlp и deno (deno нужен yt-dlp для работы с YouTube)"
curl -fsSL -o /usr/local/bin/yt-dlp "https://github.com/yt-dlp/yt-dlp/releases/latest/download/$YTDLP_ASSET"
chmod 755 /usr/local/bin/yt-dlp
tmp="$(mktemp -d)"
curl -fsSL -o "$tmp/deno.zip" "https://github.com/denoland/deno/releases/latest/download/$DENO_ASSET"
unzip -oq "$tmp/deno.zip" -d /usr/local/bin
chmod 755 /usr/local/bin/deno
rm -rf "$tmp"
echo "yt-dlp $(/usr/local/bin/yt-dlp --version), $(/usr/local/bin/deno --version | head -1)"

step "Caddy (HTTPS-сертификат выпускается автоматически)"
if ! command -v caddy >/dev/null; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -q
  apt-get install -y -q caddy
fi

step "Пользователь сервиса и папка данных"
id "$APP_USER" &>/dev/null || useradd --system --home-dir "$APP_DIR/data/home" --shell /usr/sbin/nologin "$APP_USER"
mkdir -p "$APP_DIR/data/home"
chown -R "$APP_USER:$APP_USER" "$APP_DIR/data"

step "Настройки ($ENV_FILE)"
[[ -f "$ENV_FILE" ]] || cp "$APP_DIR/.env.example" "$ENV_FILE"
get_env() { grep -E "^$1=" "$ENV_FILE" | tail -1 | cut -d= -f2- || true; }
set_env() {
  if grep -qE "^$1=" "$ENV_FILE"; then
    sed -i "s|^$1=.*|$1=$2|" "$ENV_FILE"
  else
    echo "$1=$2" >> "$ENV_FILE"
  fi
}
# Не заполненное в .env спрашиваем, пока не введут (или берём из переменных окружения при запуске)
ask_env() {
  local key=$1 question=$2 value="${!1:-}"
  [[ -z "$value" ]] && value="$(get_env "$key")"
  while [[ -z "$value" && -t 0 ]]; do
    read -rp "$question: " value
  done
  [[ -n "$value" ]] && set_env "$key" "$value"
  return 0
}
set_env PUBLIC_URL "https://$DOMAIN"
ask_env TWITCH_CLIENT_ID "Twitch Client ID"
ask_env TWITCH_CLIENT_SECRET "Twitch Client Secret"
ask_env ALLOWED_CHANNELS "Логины Twitch-каналов через запятую, которым разрешено входить в панель"
chown "root:$APP_USER" "$ENV_FILE"
chmod 640 "$ENV_FILE"
PORT="$(get_env PORT)"
PORT="${PORT:-3000}"

step "Служба systemd"
cat > "/etc/systemd/system/$SERVICE.service" <<EOF
[Unit]
Description=Twitch music requests
After=network-online.target
Wants=network-online.target

[Service]
User=$APP_USER
WorkingDirectory=$APP_DIR
ExecStart=$(command -v node) --env-file=$ENV_FILE src/server.js
Restart=always
RestartSec=3
Environment=HOME=$APP_DIR/data/home
Environment=PATH=/usr/local/bin:/usr/bin:/bin
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=$APP_DIR/data
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF

# YouTube регулярно меняется — без свежего yt-dlp скачивание ломается
cat > /etc/systemd/system/yt-dlp-update.service <<'EOF'
[Unit]
Description=Update yt-dlp

[Service]
Type=oneshot
ExecStart=/usr/local/bin/yt-dlp -U
EOF
cat > /etc/systemd/system/yt-dlp-update.timer <<'EOF'
[Unit]
Description=Update yt-dlp daily

[Timer]
OnCalendar=daily
RandomizedDelaySec=1h
Persistent=true

[Install]
WantedBy=timers.target
EOF

systemctl daemon-reload
systemctl enable --now yt-dlp-update.timer >/dev/null
systemctl enable "$SERVICE" >/dev/null
systemctl restart "$SERVICE"

step "Caddy: https://$DOMAIN → 127.0.0.1:$PORT"
cat > /etc/caddy/twitch-music.caddy <<EOF
$DOMAIN {
	reverse_proxy 127.0.0.1:$PORT
}
EOF
CADDYFILE=/etc/caddy/Caddyfile
if [[ ! -f "$CADDYFILE" ]] || grep -q '/usr/share/caddy' "$CADDYFILE"; then
  # Стандартный Caddyfile из пакета — заменяем целиком
  echo "import /etc/caddy/twitch-music.caddy" > "$CADDYFILE"
elif ! grep -q 'twitch-music.caddy' "$CADDYFILE"; then
  echo "import /etc/caddy/twitch-music.caddy" >> "$CADDYFILE"
fi
caddy validate --config "$CADDYFILE" --adapter caddyfile >/dev/null
systemctl enable caddy >/dev/null
systemctl reload caddy || systemctl restart caddy

if command -v ufw >/dev/null && ufw status | grep -q 'Status: active'; then
  ufw allow 80/tcp >/dev/null
  ufw allow 443/tcp >/dev/null
fi

apt-get clean

step "Проверки"
SERVER_IP="$(curl -fsS4 https://api.ipify.org || true)"
DOMAIN_IP="$(getent ahostsv4 "$DOMAIN" | awk 'NR==1 {print $1}' || true)"
if [[ -n "$SERVER_IP" && "$SERVER_IP" != "$DOMAIN_IP" ]]; then
  warn "Домен $DOMAIN указывает на ${DOMAIN_IP:-никуда}, а IP сервера — $SERVER_IP."
  warn "Добавьте у регистратора A-запись $DOMAIN → $SERVER_IP, иначе HTTPS не заработает."
else
  echo "DNS: $DOMAIN → $SERVER_IP — ок"
fi

if sudo -u "$APP_USER" env HOME="$APP_DIR/data/home" PATH=/usr/local/bin:/usr/bin:/bin \
  yt-dlp --ignore-config --quiet --no-warnings --simulate "https://www.youtube.com/watch?v=dQw4w9WgXcQ" 2>/tmp/ytdlp-check.log; then
  echo "YouTube: сервер может скачивать видео — ок"
else
  warn "YouTube не отдал видео этому серверу:"
  tail -3 /tmp/ytdlp-check.log
  warn "Если там «Sign in to confirm you're not a bot» — настройте YTDLP_COOKIES, см. README."
fi

sleep 2
if systemctl is-active --quiet "$SERVICE"; then
  echo "Служба $SERVICE работает"
else
  warn "Служба $SERVICE не запустилась, смотрите: journalctl -u $SERVICE -n 50"
fi

for key in TWITCH_CLIENT_ID TWITCH_CLIENT_SECRET ALLOWED_CHANNELS; do
  if [[ -z "$(get_env $key)" ]]; then
    warn "\nНе заполнен $key в $ENV_FILE — без него войти в панель не получится."
    warn "Заполните и перезапустите: sudo systemctl restart $SERVICE"
  fi
done

echo -e "\n\033[1;32mГотово!\033[0m"
echo "  Сайт:            https://$DOMAIN"
echo "  В приложении Twitch (dev.twitch.tv/console/apps) должен быть OAuth Redirect URL:"
echo "                   https://$DOMAIN/auth/callback"
echo "  Журнал:          journalctl -u $SERVICE -f"
echo "  Обновление:      sudo bash $APP_DIR/deploy/update.sh"
