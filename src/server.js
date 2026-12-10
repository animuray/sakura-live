import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import * as channels from './channels.js';
import { env } from './config.js';
import * as media from './media.js';
import * as sessions from './sessions.js';
import * as auth from './twitch/auth.js';

const PUBLIC_DIR = path.resolve(import.meta.dirname, '..', 'public');
const REWARD_FIELDS = ['rewardTitle', 'rewardCost', 'rewardPrompt'];
const PUBLIC_ORIGIN = new URL(env.publicUrl).origin;

// ---------- живые обновления (SSE) ----------

const clients = new Set(); // { res, channelId, role: 'dashboard' | 'player', kind }
const send = (client, msg) => client.res.write(`data: ${JSON.stringify(msg)}\n\n`);
const scheduled = new Set();

function pushState(channel) {
  if (scheduled.has(channel.id)) return;
  scheduled.add(channel.id);
  setImmediate(() => {
    scheduled.delete(channel.id);
    const dashboard = channel.snapshot();
    const player = channel.playerSnapshot();
    for (const c of clients) {
      if (c.channelId === channel.id) send(c, { type: 'state', state: c.role === 'player' ? player : dashboard });
    }
  });
}

channels.events.on('created', (channel) => {
  channel.on('change', () => pushState(channel));
  // Позицию трека получают панель и плеер для наушников — он подстраивается под плеер стрима
  channel.on('progress', (progress) => {
    for (const c of clients) {
      if (c.channelId === channel.id && (c.role === 'dashboard' || c.kind === 'monitor')) send(c, { type: 'progress', ...progress });
    }
  });
});

function openStream(req, res, channel, role, kind = 'audio') {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  const client = { res, channelId: channel.id, role, kind };
  clients.add(client);
  send(client, { type: 'state', state: role === 'player' ? channel.playerSnapshot() : channel.snapshot() });
  if (role === 'player') channel.playerConnected(kind);
  req.on('close', () => {
    clients.delete(client);
    if (role === 'player') channel.playerDisconnected(kind);
  });
}

function dropPlayers(channel) {
  for (const c of clients) if (c.channelId === channel.id && c.role === 'player') c.res.end();
}

setInterval(() => {
  // Обычным сообщением, а не комментарием: по нему страницы понимают, что соединение живое
  for (const c of clients) send(c, { type: 'ping' });
}, 20_000);

// ---------- ответы ----------

function sendPage(res, name) {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  fs.createReadStream(path.join(PUBLIC_DIR, name)).pipe(res);
}

function sendStatic(res, name, type) {
  const file = path.join(PUBLIC_DIR, name);
  if (!fs.existsSync(file)) return res.writeHead(404).end('Not found');
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
  fs.createReadStream(file).pipe(res);
}

function sendMessagePage(res, status, text) {
  const safe = text.replace(/[&<>"]/g, (ch) => `&#${ch.charCodeAt(0)};`);
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<body style="font:16px sans-serif;background:#0e0e10;color:#efeff1;padding:40px">
<p>${safe}</p><p><a href="/" style="color:#bf94ff">На главную</a></p>`);
}

const redirect = (res, location) => res.writeHead(302, { Location: location }).end();
const json = (res, status, body) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));

// ---------- вход ----------

function cookies(req) {
  const result = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0) result[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
  }
  return result;
}

function setSessionCookie(res, sid, maxAge) {
  res.setHeader('Set-Cookie', `sid=${sid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${env.secureCookies ? '; Secure' : ''}`);
}

// Канал, убранный из ALLOWED_CHANNELS, сразу теряет доступ к панели и плееру
const allowed = (channel) => (channel && env.isAllowed(channel.login) ? channel : null);
const sessionChannel = (req) => allowed(channels.get(sessions.channelIdOf(cookies(req).sid)));
const playerChannel = (key) => allowed(channels.byPlayerKey(key));

const oauthStates = new Map(); // state → срок годности

function login(req, res) {
  if (!env.clientId || !env.clientSecret) {
    return sendMessagePage(res, 500, 'Сервер не настроен: администратору нужно заполнить TWITCH_CLIENT_ID и TWITCH_CLIENT_SECRET в .env.');
  }
  const now = Date.now();
  for (const [state, expires] of oauthStates) if (expires < now) oauthStates.delete(state);
  const state = crypto.randomUUID();
  oauthStates.set(state, now + 10 * 60_000);
  redirect(res, auth.authorizeUrl(state));
}

async function callback(req, res, url) {
  const params = url.searchParams;
  const fail = (text) => redirect(res, `/?error=${encodeURIComponent(text)}`);
  if (params.get('error')) return fail(`Вход отменён: ${params.get('error_description') || params.get('error')}`);
  const state = params.get('state');
  if (!state || !oauthStates.delete(state)) return fail('Ссылка входа устарела, попробуйте ещё раз');

  const { userId, login: twitchLogin, tokens } = await auth.exchangeCode(params.get('code'));
  // Сервис только для своих: канал должен быть в ALLOWED_CHANNELS, пустой список не пускает никого
  if (!env.isAllowed(twitchLogin)) {
    return fail(`Канал ${twitchLogin} не подключён к этому сервису. Попросите администратора добавить его`);
  }
  const channel = channels.getOrCreate(userId);
  channel.log.info(`Вход выполнен: ${twitchLogin}`);
  channel.connect({ login: twitchLogin, tokens });
  setSessionCookie(res, sessions.create(userId), sessions.MAX_AGE_SEC);
  redirect(res, '/');
}

// ---------- маршруты ----------

const actions = {
  pause: (ch) => ch.queue.setPaused(true),
  resume: (ch) => ch.queue.setPaused(false),
  skip: (ch) => ch.queue.skip(),
  remove: (ch, b) => ch.queue.remove(b.id),
  move: (ch, b) => ch.queue.move(b.id, Math.sign(Number(b.delta))),
  add: (ch, b) => ch.requests.addManual(b.input),
  'test-request': (ch, b) => ch.requests.test(b),
  volume: (ch, b) => ch.updateSettings({ monitorVolume: b.value }),
  settings: async (ch, b) => {
    const rewardChanged = REWARD_FIELDS.some((key) => key in b && String(b[key]).trim() !== String(ch.settings[key]));
    ch.updateSettings(b);
    if (rewardChanged) await ch.applyRewardSettings();
  },
  'requests-open': (ch, b) => ch.setRequestsOpen(Boolean(b.open)),
  reconnect: (ch) => ch.start(),
  'valorant-settings': (ch, b) => ch.valorant.updateConfig(b),
  'valorant-check': async (ch) => {
    await ch.valorant.poll();
    return ch.valorant.status;
  },
  'valorant-reset': (ch) => ch.valorant.resetSession(),
  'player-key': (ch) => {
    ch.regeneratePlayerKey();
    dropPlayers(ch);
  },
  logout: (ch, b, req, res) => {
    sessions.destroy(cookies(req).sid);
    setSessionCookie(res, '', 0);
  },
  disconnect: (ch, b, req, res) => {
    ch.disconnect();
    sessions.destroyForChannel(ch.id);
    setSessionCookie(res, '', 0);
  },
};

const playerActions = {
  progress: (ch, b) => ch.queue.setProgress(b.trackId, Number(b.position), Number(b.duration)),
  ended: (ch, b) => ch.queue.ended(b.trackId),
  error: (ch, b) => ch.queue.failed(b.trackId, b.code),
};

async function readJson(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 100_000) throw new Error('Слишком большой запрос');
  }
  return raw ? JSON.parse(raw) : {};
}

async function handleGet(req, res, url) {
  const p = url.pathname;
  if (p === '/') {
    const sid = cookies(req).sid;
    if (!sessionChannel(req)) return sendPage(res, 'index.html');
    // Каждый заход продлевает вход — из приложения на телефоне не выкидывает
    sessions.renew(sid);
    setSessionCookie(res, sid, sessions.MAX_AGE_SEC);
    return sendPage(res, 'dashboard.html');
  }
  if (p === '/guide') return sendPage(res, 'guide.html');
  // Сайт только для своих — поисковикам тут делать нечего
  if (p === '/robots.txt') return res.writeHead(200, { 'Content-Type': 'text/plain' }).end('User-agent: *\nDisallow: /\n');
  if (/^\/(guide|icons|ranks|brand)\/[\w-]+\.png$/.test(p)) return sendStatic(res, p, 'image/png');
  if (p === '/brand/logo.svg') return sendStatic(res, p, 'image/svg+xml');
  if (/^\/fonts\/[\w-]+\.woff2$/.test(p)) return sendStatic(res, p, 'font/woff2');
  if (p === '/favicon.ico') return sendStatic(res, '/icons/favicon-32.png', 'image/png');
  if (p === '/manifest.webmanifest') return sendStatic(res, p, 'application/manifest+json');
  if (p === '/sw.js') return sendStatic(res, p, 'text/javascript; charset=utf-8');
  if (p === '/auth/login') return login(req, res);
  if (p === '/auth/callback') return callback(req, res, url);
  if (p === '/api/events') {
    const channel = sessionChannel(req);
    if (!channel) return json(res, 401, { error: 'Нужно войти' });
    return openStream(req, res, channel, 'dashboard');
  }

  let m = p.match(/^\/player\/([\da-f]{32})$/);
  if (m) {
    if (!playerChannel(m[1])) return sendMessagePage(res, 404, 'Ссылка на плеер устарела. Скопируйте новую в панели управления.');
    return sendPage(res, 'player.html');
  }
  m = p.match(/^\/overlay\/valorant\/([\da-f]{32})$/);
  if (m) {
    if (!playerChannel(m[1])) return sendMessagePage(res, 404, 'Ссылка на оверлей устарела. Скопируйте новую в панели управления.');
    return sendPage(res, 'valorant.html');
  }
  m = p.match(/^\/api\/overlay\/([\da-f]{32})\/valorant$/);
  if (m) {
    const channel = playerChannel(m[1]);
    if (!channel) return json(res, 404, { error: 'Ссылка на оверлей устарела' });
    res.setHeader('Cache-Control', 'no-store');
    return json(res, 200, channel.valorant.overlay());
  }
  m = p.match(/^\/api\/player\/([\da-f]{32})\/events$/);
  if (m) {
    const channel = playerChannel(m[1]);
    if (!channel) return json(res, 404, { error: 'Ссылка на плеер устарела' });
    const kind = url.searchParams.get('kind');
    return openStream(req, res, channel, 'player', ['video', 'monitor'].includes(kind) ? kind : 'audio');
  }
  m = p.match(/^\/media\/([\da-f]{32})\/([\w-]{11})\/(audio|video)$/);
  if (m) {
    const channel = playerChannel(m[1]);
    // Отдаём только треки из очереди этого канала — иначе сервер стал бы открытой качалкой YouTube
    if (!channel || !channel.queue.hasVideo(m[2])) return res.writeHead(404).end('Not found');
    try {
      return media.serveFile(req, res, await media.ensure(m[2], m[3]));
    } catch (err) {
      return res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' }).end(err.message);
    }
  }
  m = p.match(/^\/thumb\/([\w-]{11})$/);
  if (m && channels.anyHasVideo(m[1])) {
    try {
      return media.serveFile(req, res, await media.thumbnail(m[1]));
    } catch {
      return res.writeHead(404).end('Not found');
    }
  }
  res.writeHead(404).end('Not found');
}

async function handlePost(req, res, url) {
  // Только JSON и только со своего сайта: чужая страница не сможет управлять очередью
  if (!req.headers['content-type']?.startsWith('application/json')) throw new Error('Ожидается JSON');
  if (req.headers.origin && req.headers.origin !== PUBLIC_ORIGIN) return json(res, 403, { error: 'Чужой источник запроса' });

  const playerMatch = url.pathname.match(/^\/api\/player\/([\da-f]{32})\/(\w+)$/);
  if (playerMatch) {
    const channel = playerChannel(playerMatch[1]);
    const action = playerActions[playerMatch[2]];
    if (!channel || !action) return json(res, 404, { error: 'Not found' });
    action(channel, await readJson(req));
    return json(res, 200, { ok: true });
  }

  const action = url.pathname.startsWith('/api/') && actions[url.pathname.slice(5)];
  if (!action) return json(res, 404, { error: 'Not found' });
  const channel = sessionChannel(req);
  if (!channel) return json(res, 401, { error: 'Сессия истекла — обновите страницу и войдите заново' });
  const result = await action(channel, await readJson(req), req, res);
  json(res, 200, result ?? { ok: true });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, PUBLIC_ORIGIN);
  try {
    if (req.method === 'GET' || req.method === 'HEAD') return await handleGet(req, res, url);
    if (req.method === 'POST') return await handlePost(req, res, url);
    res.writeHead(405).end();
  } catch (err) {
    if (res.headersSent) return res.end();
    if (req.method === 'GET') return sendMessagePage(res, 400, err.message);
    json(res, 400, { error: err.message });
  }
});

server.listen(env.port, env.host, () => {
  console.log(`Сервис запущен: ${env.publicUrl} (слушает ${env.host}:${env.port})`);
  if (!env.clientId || !env.clientSecret) console.warn('Не заполнены TWITCH_CLIENT_ID и TWITCH_CLIENT_SECRET — вход через Twitch не заработает');
  if (!env.allowedChannels.length) console.warn('ALLOWED_CHANNELS пуст — войти не сможет ни один канал. Впишите логины в .env');
  channels.loadAll();
});
