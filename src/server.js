import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { env, settings, updateSettings } from './config.js';
import * as log from './log.js';
import { queue } from './queue.js';
import * as requests from './requests.js';
import * as auth from './twitch/auth.js';
import * as twitch from './twitch/connection.js';

const PUBLIC_DIR = path.resolve(import.meta.dirname, '..', 'public');
const REWARD_FIELDS = ['rewardTitle', 'rewardCost', 'rewardPrompt'];

const clients = new Set();
const players = () => [...clients].filter((c) => c.role === 'player').length;

function snapshot() {
  return {
    queue: queue.snapshot(),
    settings,
    twitch: { ...twitch.status, user: auth.getUser(), configured: Boolean(env.clientId && env.clientSecret) },
    players: players(),
    youtubeApi: Boolean(env.youtubeApiKey),
    log: log.entries,
    playerUrl: `http://localhost:${env.port}/player`,
  };
}

const send = (client, msg) => client.res.write(`data: ${JSON.stringify(msg)}\n\n`);

let pushScheduled = false;
function pushState() {
  if (pushScheduled) return;
  pushScheduled = true;
  setImmediate(() => {
    pushScheduled = false;
    const state = snapshot();
    for (const c of clients) send(c, { type: 'state', state });
  });
}

queue.on('change', pushState);
queue.on('progress', (progress) => {
  for (const c of clients) if (c.role === 'dashboard') send(c, { type: 'progress', ...progress });
});
twitch.events.on('change', pushState);
log.events.on('entry', pushState);

function events(req, res, url) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  const client = { res, role: url.searchParams.get('role') === 'player' ? 'player' : 'dashboard' };
  clients.add(client);
  send(client, { type: 'state', state: snapshot() });
  if (client.role === 'player') {
    log.info('Плеер подключился');
  }
  req.on('close', () => {
    clients.delete(client);
    if (client.role === 'player') log.info('Плеер отключился');
  });
}

setInterval(() => {
  for (const c of clients) c.res.write(': ping\n\n');
}, 20_000);

function sendPage(res, name) {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  fs.createReadStream(path.join(PUBLIC_DIR, name)).pipe(res);
}

function sendImage(res, pathname) {
  const file = path.join(PUBLIC_DIR, pathname);
  if (!fs.existsSync(file)) return res.writeHead(404).end('Not found');
  res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-cache' });
  fs.createReadStream(file).pipe(res);
}

function sendMessagePage(res, status, text) {
  const safe = text.replace(/[&<>"]/g, (ch) => `&#${ch.charCodeAt(0)};`);
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><meta charset="utf-8"><body style="font:16px sans-serif;background:#0e0e10;color:#efeff1;padding:40px">
<p>${safe}</p><p><a href="/" style="color:#bf94ff">Вернуться в панель</a></p>`);
}

const pages = {
  '/': (req, res) => sendPage(res, 'dashboard.html'),
  '/player': (req, res) => sendPage(res, 'player.html'),
  '/guide': (req, res) => sendPage(res, 'guide.html'),
  '/api/events': events,
  '/auth/login': (req, res) => {
    if (!env.clientId || !env.clientSecret) return sendMessagePage(res, 500, 'Заполните TWITCH_CLIENT_ID и TWITCH_CLIENT_SECRET в .env и перезапустите программу.');
    res.writeHead(302, { Location: auth.authorizeUrl() }).end();
  },
  '/auth/callback': async (req, res, url) => {
    const params = url.searchParams;
    if (params.get('error')) throw new Error(`Вход отменён: ${params.get('error_description') || params.get('error')}`);
    const user = await auth.handleCallback({ code: params.get('code'), state: params.get('state') });
    log.info(`Вход выполнен: ${user.login}`);
    twitch.start();
    res.writeHead(302, { Location: '/' }).end();
  },
};

const actions = {
  'player/progress': (b) => queue.setProgress(b.trackId, Number(b.position), Number(b.duration)),
  'player/ended': (b) => queue.ended(b.trackId),
  'player/error': (b) => queue.failed(b.trackId, b.code),
  pause: () => queue.setPaused(true),
  resume: () => queue.setPaused(false),
  skip: () => queue.skip(),
  remove: (b) => queue.remove(b.id),
  move: (b) => queue.move(b.id, Math.sign(Number(b.delta))),
  add: (b) => requests.addManual(String(b.input ?? '')),
  'test-request': (b) => requests.testRedemption(b),
  volume: (b) => {
    updateSettings({ volume: b.value });
    pushState();
  },
  settings: async (b) => {
    const rewardChanged = REWARD_FIELDS.some((key) => key in b && String(b[key]).trim() !== String(settings[key]));
    updateSettings(b);
    pushState();
    if (rewardChanged) await twitch.applyRewardSettings();
  },
  'requests-open': (b) => twitch.setRequestsOpen(Boolean(b.open)),
  reconnect: () => twitch.start(),
  logout: () => twitch.logout(),
};

async function readJson(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 100_000) throw new Error('Слишком большой запрос');
  }
  return raw ? JSON.parse(raw) : {};
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    if (req.method === 'GET' && pages[url.pathname]) return await pages[url.pathname](req, res, url);
    if (req.method === 'GET' && /^\/guide\/[\w-]+\.png$/.test(url.pathname)) return sendImage(res, url.pathname);

    const action = req.method === 'POST' && url.pathname.startsWith('/api/') && actions[url.pathname.slice(5)];
    if (!action) return res.writeHead(404).end('Not found');
    // Только JSON: обычная HTML-форма с чужого сайта не сможет дёрнуть управление
    if (!req.headers['content-type']?.startsWith('application/json')) throw new Error('Ожидается JSON');
    const result = await action(await readJson(req));
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result ?? { ok: true }));
  } catch (err) {
    if (res.headersSent) return;
    if (req.method === 'GET') return sendMessagePage(res, 400, err.message);
    res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: err.message }));
  }
});

server.listen(env.port, '127.0.0.1', () => {
  console.log(`\nПанель управления:  http://localhost:${env.port}`);
  console.log(`Плеер для OBS:      http://localhost:${env.port}/player\n`);
  if (!env.clientId || !env.clientSecret) log.warn('Не заполнен .env — см. README');
  twitch.start();
});
