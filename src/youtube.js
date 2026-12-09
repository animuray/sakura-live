import { env } from './config.js';

// Ошибка, причину которой можно показать зрителю в чате
export class RequestError extends Error {}

const LINK_RE = /(?:youtube\.com\/(?:watch\?(?:[^\s#]*&)?v=|shorts\/|embed\/|live\/|v\/)|youtu\.be\/)([\w-]{11})/i;

const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
  'Accept-Language': 'ru-RU,ru;q=0.9,en;q=0.8',
  Cookie: 'CONSENT=YES+1',
};

export const parseVideoId = (text) => text.match(LINK_RE)?.[1] ?? null;

function parseIsoDuration(iso) {
  const m = iso?.match(/^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);
  if (!m) return null;
  const [d, h, min, s] = m.slice(1).map((v) => Number(v) || 0);
  return ((d * 24 + h) * 60 + min) * 60 + s;
}

const parseClock = (text) => /^\d+(:\d+)+$/.test(text?.trim() ?? '')
  ? text.trim().split(':').reduce((acc, part) => acc * 60 + Number(part), 0)
  : null;

async function apiGet(resource, params) {
  const query = new URLSearchParams({ ...params, key: env.youtubeApiKey });
  const res = await fetch(`https://www.googleapis.com/youtube/v3/${resource}?${query}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`YouTube API: ${data.error?.message || res.status}`);
  return data.items;
}

async function videosFromApi(ids) {
  const items = await apiGet('videos', { part: 'snippet,contentDetails,status', id: ids.join(',') });
  return items
    .map((v) => ({
      videoId: v.id,
      title: v.snippet.title,
      author: v.snippet.channelTitle,
      durationSec: parseIsoDuration(v.contentDetails.duration),
      embeddable: v.status.embeddable,
      live: v.snippet.liveBroadcastContent !== 'none',
    }))
    .sort((a, b) => ids.indexOf(a.videoId) - ids.indexOf(b.videoId));
}

// Без ключа API: oEmbed отвечает 401, если автор запретил встраивание,
// а длительность берём со страницы ролика (лучшее, что есть без ключа)
async function videoFromWeb(videoId) {
  const url = `https://www.youtube.com/watch?v=${videoId}`;
  const res = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(url)}`);
  if (res.status === 401 || res.status === 403) return { videoId, title: videoId, embeddable: false };
  if (!res.ok) return null;
  const oembed = await res.json();
  const video = { videoId, title: oembed.title, author: oembed.author_name, durationSec: null, embeddable: true, live: false };
  try {
    const html = await (await fetch(url, { headers: BROWSER_HEADERS })).text();
    const length = html.match(/"lengthSeconds":"(\d+)"/);
    if (length) video.durationSec = Number(length[1]);
    video.live = video.durationSec === 0 || html.includes('"isLiveNow":true');
  } catch {
    // длительность узнаем от плеера во время воспроизведения
  }
  return video;
}

export async function getVideo(videoId) {
  if (env.youtubeApiKey) return (await videosFromApi([videoId]))[0] ?? null;
  return videoFromWeb(videoId);
}

function collectVideoRenderers(node, out) {
  if (!node || typeof node !== 'object' || out.length >= 10) return;
  if (node.videoRenderer?.videoId) {
    out.push(node.videoRenderer);
    return;
  }
  for (const value of Object.values(node)) collectVideoRenderers(value, out);
}

async function searchWeb(query) {
  const params = new URLSearchParams({ search_query: query, sp: 'EgIQAQ==' }); // только видео
  const html = await (await fetch(`https://www.youtube.com/results?${params}`, { headers: BROWSER_HEADERS })).text();
  const json = html.match(/var ytInitialData = (\{.*?\});<\/script>/s)?.[1];
  if (!json) throw new Error('YouTube изменил страницу поиска, добавьте YOUTUBE_API_KEY в .env');
  const renderers = [];
  collectVideoRenderers(JSON.parse(json), renderers);
  // Разметка выдачи у YouTube бывает разной, поэтому длительность ищем в двух местах,
  // а трансляцией считаем только явно помеченное. Остальное перепроверит getVideo.
  return renderers.map((r) => {
    const overlay = r.thumbnailOverlays?.find((o) => o.thumbnailOverlayTimeStatusRenderer)?.thumbnailOverlayTimeStatusRenderer;
    return {
      videoId: r.videoId,
      title: r.title?.runs?.[0]?.text ?? r.videoId,
      author: r.ownerText?.runs?.[0]?.text ?? '',
      durationSec: parseClock(r.lengthText?.simpleText ?? overlay?.text?.simpleText),
      embeddable: null, // неизвестно, проверим через getVideo
      live: overlay?.style === 'LIVE' || Boolean(r.badges?.some((b) => b.metadataBadgeRenderer?.style === 'BADGE_STYLE_TYPE_LIVE_NOW')),
    };
  });
}

export async function search(query) {
  if (!env.youtubeApiKey) return searchWeb(query);
  const items = await apiGet('search', { part: 'snippet', type: 'video', videoEmbeddable: 'true', maxResults: '5', q: query });
  const ids = items.map((item) => item.id.videoId);
  return ids.length ? videosFromApi(ids) : [];
}
