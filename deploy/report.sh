#!/usr/bin/env bash
# Отчёт о сбоях за последние N дней (по умолчанию 7): sudo bash deploy/report.sh 7
set -uo pipefail

DAYS="${1:-7}"
SINCE="$DAYS days ago"
SERVICE=twitch-music

section() { echo -e "\n\033[1;35m==> $*\033[0m"; }
show() {
  # Печатает найденное или «ничего», чтобы пустой раздел не выглядел как ошибка скрипта
  local text
  text="$(cat)"
  if [[ -n "$text" ]]; then echo "$text"; else echo "  — ничего"; fi
}
app_log() { journalctl -u "$SERVICE" --since "$SINCE" -o short-iso --no-pager; }

echo "Отчёт за $DAYS дн. (время сервера: $(date '+%Y-%m-%d %H:%M %Z'))"

section "Перезапуски и падения службы"
journalctl -u "$SERVICE" --since "$SINCE" -o short-iso --no-pager \
  | grep -E "Сервис запущен|Main process exited|Failed with result|Stopped |Scheduled restart" | show

section "Нехватка памяти (система убивала процессы)"
journalctl -k --since "$SINCE" -o short-iso --no-pager | grep -iE "out of memory|oom-kill|killed process" | show

section "Ошибки сервиса"
app_log | grep -E "Error|ERR|Ошибка|ошибк|Не удалось|не удалось|не воспроизводится|не играет|не подключён больше|EventSub|yt-dlp|Доступ к Twitch|HenrikDev|отозвал" | show

section "Плеер в OBS: подключения и отключения"
app_log | grep -E "Плеер (\(видео\) )?(подключился|отключился)" | tail -n 60 | show

section "Заказы (по ним видно, был ли подключён плеер в момент заказа)"
app_log | grep -E "заказал «|Стрим (начался|закончился)" | grep -v "Тест:" | tail -n 60 | show

section "Возвраты баллов"
app_log | grep -E "сняты с возвратом|снимаю трек|Баллы возвращены|не воспроизводится" | show

section "Отклонённые заказы (сколько и почему)"
app_log | grep -oE "отклонён заказ .*: .*" | sed -E 's/.*\): //' | sort | uniq -c | sort -rn | show

section "Ошибки HTTPS-прокси (Caddy)"
journalctl -u caddy --since "$SINCE" -o short-iso --no-pager | grep -E '"level":"error"' | cut -c1-220 | tail -n 30 | show

section "Сейчас"
systemctl is-active "$SERVICE" >/dev/null && echo "Служба работает с $(systemctl show -p ActiveEnterTimestamp --value "$SERVICE")" || echo "Служба НЕ работает"
free -m | awk '/^Mem:/ {printf "Память: занято %d из %d МБ\n", $3, $2} /^Swap:/ {printf "Подкачка: занято %d из %d МБ\n", $3, $2}'
df -h / | awk 'NR==2 {print "Диск: занято " $3 " из " $2 " (" $5 ")"}'
