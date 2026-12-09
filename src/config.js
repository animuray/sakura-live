import { load, save } from './store.js';

export const env = {
  port: Number(process.env.PORT) || 3000,
  clientId: process.env.TWITCH_CLIENT_ID?.trim() || '',
  clientSecret: process.env.TWITCH_CLIENT_SECRET?.trim() || '',
  youtubeApiKey: process.env.YOUTUBE_API_KEY?.trim() || '',
};
env.redirectUri = `http://localhost:${env.port}/auth/callback`;

const DEFAULTS = {
  rewardTitle: 'Заказать трек',
  rewardCost: 300,
  rewardPrompt: 'Ссылка на YouTube или название трека',
  maxDurationSec: 420,
  maxQueue: 30,
  perUserLimit: 2,
  refundOnSkip: false,
  chatReplies: true,
  volume: 50,
};

const LIMITS = {
  rewardCost: [1, 10_000_000],
  maxDurationSec: [0, 24 * 3600],
  maxQueue: [1, 500],
  perUserLimit: [0, 100],
  volume: [0, 100],
};

export const settings = { ...DEFAULTS, ...load('settings', {}) };

export function updateSettings(patch) {
  for (const [key, fallback] of Object.entries(DEFAULTS)) {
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
    settings[key] = value;
  }
  save('settings', settings);
  return settings;
}
