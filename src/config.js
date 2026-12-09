const port = Number(process.env.PORT) || 3000;
const list = (value) => (value || '').split(/[\s,]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);

export const env = {
  port,
  // На сервере слушаем только локальный интерфейс — снаружи запросы приходят через Caddy
  host: process.env.HOST || '127.0.0.1',
  publicUrl: (process.env.PUBLIC_URL || `http://localhost:${port}`).replace(/\/+$/, ''),
  clientId: process.env.TWITCH_CLIENT_ID?.trim() || '',
  clientSecret: process.env.TWITCH_CLIENT_SECRET?.trim() || '',
  // Логины Twitch, которым разрешено входить в панель. Пусто — никому
  allowedChannels: list(process.env.ALLOWED_CHANNELS),
  youtubeApiKey: process.env.YOUTUBE_API_KEY?.trim() || '',
  ytdlpPath: process.env.YTDLP_PATH?.trim() || 'yt-dlp',
  ytdlpCookies: process.env.YTDLP_COOKIES?.trim() || '',
  ytdlpArgs: (process.env.YTDLP_ARGS || '').split(/\s+/).filter(Boolean),
  mediaCacheMb: Number(process.env.MEDIA_CACHE_MB) || 2000,
  henrikApiUrl: (process.env.HENRIK_API_URL || 'https://api.henrikdev.xyz').replace(/\/+$/, ''),
};
env.redirectUri = `${env.publicUrl}/auth/callback`;
env.isAllowed = (login) => env.allowedChannels.includes(String(login).toLowerCase());
env.secureCookies = env.publicUrl.startsWith('https://');

// Подсказка из версий, где был поиск по названию, — заменяем на актуальную
export const LEGACY_PROMPTS = ['Ссылка на YouTube или название трека'];

export const DEFAULT_SETTINGS = {
  rewardTitle: 'Заказать трек',
  rewardCost: 300,
  rewardPrompt: 'Вставьте ссылку на трек с YouTube',
  maxDurationSec: 420,
  maxQueue: 30,
  perUserLimit: 2,
  refundOnSkip: false,
  chatReplies: true,
  // Громкость плеера для наушников. Громкость на стриме задаётся ползунком источника в OBS
  monitorVolume: 50,
};

const LIMITS = {
  rewardCost: [1, 10_000_000],
  maxDurationSec: [0, 24 * 3600],
  maxQueue: [1, 500],
  perUserLimit: [0, 100],
  monitorVolume: [0, 100],
};

// Возвращает новые настройки: известные ключи, числа в допустимых пределах
export function mergeSettings(current, patch) {
  const next = { ...DEFAULT_SETTINGS, ...current };
  for (const [key, fallback] of Object.entries(DEFAULT_SETTINGS)) {
    if (!(key in patch)) continue;
    let value = patch[key];
    if (typeof fallback === 'number') {
      value = Number(value);
      if (!Number.isFinite(value)) continue;
      const [min, max] = LIMITS[key];
      value = Math.round(Math.min(max, Math.max(min, value)));
    } else if (typeof fallback === 'boolean') {
      value = Boolean(value);
    } else {
      value = String(value).trim();
      if (!value) continue;
    }
    next[key] = value;
  }
  return next;
}
