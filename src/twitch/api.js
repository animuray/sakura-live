import { env } from '../config.js';
import * as auth from './auth.js';

export class TwitchError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function helix(method, path, { query = {}, body } = {}, retried = false) {
  const token = auth.getAccessToken();
  if (!token) throw new TwitchError(401, 'Не выполнен вход в Twitch');
  const res = await fetch(`https://api.twitch.tv/helix${path}?${new URLSearchParams(query)}`, {
    method,
    headers: {
      'Client-Id': env.clientId,
      Authorization: `Bearer ${token}`,
      ...(body && { 'Content-Type': 'application/json' }),
    },
    body: body && JSON.stringify(body),
  });
  if (res.status === 401 && !retried) {
    try {
      await auth.refresh();
    } catch {
      throw new TwitchError(401, 'Сессия Twitch истекла, войдите заново');
    }
    return helix(method, path, { query, body }, true);
  }
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new TwitchError(res.status, data.message || res.statusText);
  return data;
}

// Все вызовы ниже async, чтобы отсутствие входа приходило как отклонённый промис, а не синхронное исключение
const me = () => {
  const user = auth.getUser();
  if (!user) throw new TwitchError(401, 'Не выполнен вход в Twitch');
  return user.id;
};

export async function getOwnRewards() {
  const { data } = await helix('GET', '/channel_points/custom_rewards', {
    query: { broadcaster_id: me(), only_manageable_rewards: 'true' },
  });
  return data;
}

export async function createReward(fields) {
  const { data } = await helix('POST', '/channel_points/custom_rewards', {
    query: { broadcaster_id: me() },
    body: fields,
  });
  return data[0];
}

export async function updateReward(id, fields) {
  const { data } = await helix('PATCH', '/channel_points/custom_rewards', {
    query: { broadcaster_id: me(), id },
    body: fields,
  });
  return data[0];
}

export async function getUnfulfilledRedemptions(rewardId) {
  const { data } = await helix('GET', '/channel_points/custom_rewards/redemptions', {
    query: { broadcaster_id: me(), reward_id: rewardId, status: 'UNFULFILLED', sort: 'OLDEST', first: '50' },
  });
  return data;
}

// FULFILLED — баллы списаны окончательно, CANCELED — баллы возвращаются зрителю
export async function setRedemptionStatus(rewardId, redemptionId, status) {
  return helix('PATCH', '/channel_points/custom_rewards/redemptions', {
    query: { broadcaster_id: me(), reward_id: rewardId, id: redemptionId },
    body: { status },
  });
}

export async function sendChat(message) {
  return helix('POST', '/chat/messages', {
    body: { broadcaster_id: me(), sender_id: me(), message: message.slice(0, 500) },
  });
}

export async function subscribe(type, condition, sessionId) {
  return helix('POST', '/eventsub/subscriptions', {
    body: { type, version: '1', condition, transport: { method: 'websocket', session_id: sessionId } },
  });
}
