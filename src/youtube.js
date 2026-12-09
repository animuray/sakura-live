import { env } from './config.js';
import { describeError, runYtdlp } from './ytdlp.js';

// Ошибка, причину которой можно показать зрителю в чате.
// serverIssue — подробности для журнала, если виноват сервер, а не ролик.
export class RequestError extends Error {
  constructor(message, serverIssue) {
    super(message);
    this.serverIssue = serverIssue;
  }
}

const LINK_RE = /(?:youtube\.com\/(?:watch\?(?:[^\s#]*&)?v=|shorts\/|embed\/|live\/|v\/)|youtu\.be\/)([\w-]{11})/i;
const LIVE_STATUSES = new Set(['is_live', 'is_upcoming', 'post_live']);

export const parseVideoId = (text) => text.match(LINK_RE)?.[1] ?? null;
export const watchUrl = (videoId) => `https://www.youtube.com/watch?v=${videoId}`;

function parseIsoDuration(iso) {
  const m = iso?.match(/^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);
  if (!m) return null;
  const [d, h, min, s] = m.slice(1).map((v) => Number(v) || 0);
  return ((d * 24 + h) * 60 + min) * 60 + s;
}

async function apiGet(resource, params) {
  const query = new URLSearchParams({ ...params, key: env.youtubeApiKey });
  const res = await fetch(`https://www.googleapis.com/youtube/v3/${resource}?${query}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new RequestError('не получилось найти видео', `YouTube API: ${data.error?.message || res.status}`);
  return data.items;
}

async function videosFromApi(ids) {
  const items = await apiGet('videos', { part: 'snippet,contentDetails', id: ids.join(',') });
  return items
    .map((v) => ({
      videoId: v.id,
      title: v.snippet.title,
      author: v.snippet.channelTitle,
      durationSec: parseIsoDuration(v.contentDetails.duration),
      live: v.snippet.liveBroadcastContent !== 'none',
    }))
    .sort((a, b) => ids.indexOf(a.videoId) - ids.indexOf(b.videoId));
}

async function ytdlpJson(args) {
  try {
    return JSON.parse(await runYtdlp(['-J', ...args]));
  } catch (err) {
    const { message, serverIssue } = describeError(err);
    throw new RequestError(message, serverIssue);
  }
}

// Полная проверка через yt-dlp: заодно убеждаемся, что сервер сможет скачать ролик
export async function getVideo(videoId) {
  if (env.youtubeApiKey) {
    const [video] = await videosFromApi([videoId]);
    if (!video) throw new RequestError('видео не найдено');
    return video;
  }
  const info = await ytdlpJson(['--no-playlist', '--skip-download', watchUrl(videoId)]);
  return {
    videoId: info.id,
    title: info.title,
    author: info.channel || info.uploader || '',
    durationSec: info.duration ?? null,
    live: LIVE_STATUSES.has(info.live_status),
  };
}

export async function search(query) {
  if (env.youtubeApiKey) {
    const items = await apiGet('search', { part: 'snippet', type: 'video', maxResults: '5', q: query });
    const ids = items.map((item) => item.id.videoId);
    return ids.length ? videosFromApi(ids) : [];
  }
  const info = await ytdlpJson(['--flat-playlist', `ytsearch5:${query}`]);
  return (info.entries ?? []).filter((e) => e.id).map((e) => ({
    videoId: e.id,
    title: e.title ?? e.id,
    author: e.channel || e.uploader || '',
    durationSec: e.duration ?? null,
    live: LIVE_STATUSES.has(e.live_status),
  }));
}
