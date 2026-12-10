import fs from 'node:fs';
import path from 'node:path';
import { env } from './config.js';
import { DATA_DIR } from './store.js';
import { watchUrl } from './youtube.js';
import { describeError, runYtdlp } from './ytdlp.js';

// Сервер сам скачивает треки и отдаёт их плееру — стримеру не нужен доступ к YouTube.
// Кэш общий для всех каналов: data/media/<videoId>.<kind>.<ext>

const CACHE_DIR = path.join(DATA_DIR, 'media');
const TMP_DIR = path.join(CACHE_DIR, 'tmp');
const VIDEO_ID_RE = /^[\w-]{11}$/;
const MAX_PARALLEL = 2;
const KEEP_RECENT_MS = 30 * 60_000;

export const FORMATS = {
  audio: 'bestaudio[ext=m4a]/bestaudio',
  // H.264 до 720p — его гарантированно играет браузер OBS; ffmpeg склеивает видео и звук в mp4
  video: 'bv*[height<=720][vcodec^=avc1]+ba[ext=m4a]/bv*[height<=720]+ba/b[height<=720]/b',
};

const MIME = {
  m4a: 'audio/mp4', mp4: 'video/mp4', webm: 'video/webm', mkv: 'video/x-matroska',
  opus: 'audio/ogg', ogg: 'audio/ogg', mp3: 'audio/mpeg', jpg: 'image/jpeg',
};

const cache = new Map(); // '<videoId>.<kind>' → имя файла
const pending = new Map();
const waiting = [];
let active = 0;

fs.mkdirSync(CACHE_DIR, { recursive: true });
fs.rmSync(TMP_DIR, { recursive: true, force: true }); // недокачанное после падения
for (const name of fs.readdirSync(CACHE_DIR)) {
  const key = name.match(/^([\w-]{11}\.(?:audio|video))\.\w+$/)?.[1];
  if (key) cache.set(key, name);
}

const isValid = (videoId, kind) => VIDEO_ID_RE.test(videoId) && kind in FORMATS;

function touch(file) {
  const now = new Date();
  try {
    fs.utimesSync(file, now, now);
  } catch {
    // файл могли удалить параллельно — скачаем заново при следующем запросе
  }
}

function cachedFile(key) {
  const name = cache.get(key);
  if (!name) return null;
  const file = path.join(CACHE_DIR, name);
  if (fs.existsSync(file)) return file;
  cache.delete(key);
  return null;
}

export const isDownloading = (videoId) => [...pending.keys()].some((key) => key.startsWith(`${videoId}.`));

export function ensure(videoId, kind) {
  if (!isValid(videoId, kind)) return Promise.reject(new Error('неверный запрос'));
  const key = `${videoId}.${kind}`;
  const file = cachedFile(key);
  if (file) {
    touch(file);
    return Promise.resolve(file);
  }
  if (!pending.has(key)) {
    pending.set(key, withSlot(() => download(videoId, kind)).finally(() => pending.delete(key)));
  }
  return pending.get(key);
}

async function withSlot(task) {
  if (active >= MAX_PARALLEL) await new Promise((resolve) => waiting.push(resolve));
  active++;
  try {
    return await task();
  } finally {
    active--;
    waiting.shift()?.();
  }
}

async function download(videoId, kind) {
  const key = `${videoId}.${kind}`;
  const dir = path.join(TMP_DIR, key);
  fs.mkdirSync(dir, { recursive: true });
  try {
    await runYtdlp([
      '-f', FORMATS[kind],
      ...(kind === 'video' ? ['--merge-output-format', 'mp4'] : []),
      '--no-playlist',
      '-o', path.join(dir, `${key}.%(ext)s`),
      watchUrl(videoId),
    ], { timeout: 10 * 60_000 });
    const name = fs.readdirSync(dir).find((n) => new RegExp(`^${key.replace('.', '\\.')}\\.\\w+$`).test(n));
    if (!name) throw new Error('yt-dlp не создал файл');
    fs.renameSync(path.join(dir, name), path.join(CACHE_DIR, name));
    cache.set(key, name);
    cleanup();
    return path.join(CACHE_DIR, name);
  } catch (err) {
    const { message, serverIssue } = describeError(err);
    throw Object.assign(new Error(message), { serverIssue });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Удаляем давно не игравшие файлы, пока кэш больше MEDIA_CACHE_MB
function cleanup() {
  const limit = env.mediaCacheMb * 1024 * 1024;
  const files = [];
  for (const [key, name] of cache) {
    const file = path.join(CACHE_DIR, name);
    try {
      const stat = fs.statSync(file);
      files.push({ key, file, size: stat.size, usedAt: stat.mtimeMs });
    } catch {
      cache.delete(key);
    }
  }
  let total = files.reduce((sum, f) => sum + f.size, 0);
  for (const f of files.sort((a, b) => a.usedAt - b.usedAt)) {
    if (total <= limit) break;
    if (Date.now() - f.usedAt < KEEP_RECENT_MS) continue;
    fs.rmSync(f.file, { force: true });
    cache.delete(f.key);
    total -= f.size;
  }
}

const THUMB_DIR = path.join(CACHE_DIR, 'thumbs');
fs.mkdirSync(THUMB_DIR, { recursive: true });

// Обложки тоже идут через сервер: у стримера i.ytimg.com может быть заблокирован
export async function thumbnail(videoId) {
  if (!VIDEO_ID_RE.test(videoId)) throw new Error('неверный запрос');
  const file = path.join(THUMB_DIR, `${videoId}.jpg`);
  if (fs.existsSync(file)) return file;
  const res = await fetch(`https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`);
  if (!res.ok) throw new Error(`обложка недоступна (${res.status})`);
  fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  return file;
}

// Отдача файла с поддержкой Range — без неё браузер не умеет перематывать и продолжать с места
export function serveFile(req, res, file) {
  const { size } = fs.statSync(file);
  const headers = {
    'Content-Type': MIME[path.extname(file).slice(1)] || 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=86400',
  };
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (!range || (!range[1] && !range[2])) {
    res.writeHead(200, { ...headers, 'Content-Length': size });
    return fs.createReadStream(file).pipe(res);
  }
  const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
  const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
  if (start > end || start >= size) {
    res.writeHead(416, { 'Content-Range': `bytes */${size}` });
    return res.end();
  }
  res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
  fs.createReadStream(file, { start, end }).pipe(res);
}
