// Нужен, чтобы панель можно было установить на телефон как приложение.
// Панель показывает живые данные, поэтому ничего не кэшируем — только понятная страница без интернета.

const OFFLINE_PAGE = `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Нет связи</title></head>
<body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#0e0e10;color:#efeff1;font:16px/1.5 system-ui,sans-serif;text-align:center;padding:24px">
<div><p style="font-size:20px;font-weight:700;margin:0 0 8px">Нет связи с сервером</p>
<p style="color:#a3a3ad;margin:0 0 20px">Проверьте интернет. Заказы на стриме при этом продолжают приниматься.</p>
<button onclick="location.reload()" style="font:inherit;font-weight:600;color:#fff;background:#9147ff;border:0;border-radius:8px;padding:10px 20px">Повторить</button></div>
</body></html>`;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (event) => {
  if (event.request.mode !== 'navigate') return;
  event.respondWith(
    fetch(event.request).catch(() => new Response(OFFLINE_PAGE, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })),
  );
});
