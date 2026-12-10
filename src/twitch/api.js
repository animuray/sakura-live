import { env } from '../config.js';
import { refreshTokens } from './auth.js';

export class TwitchError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Helix API от имени одного канала. channel отдаёт токены и сохраняет обновлённые.
export class TwitchApi {
  #refreshing = null;

  constructor(channel) {
    this.channel = channel;
  }

  #me() {
    if (!this.channel.tokens) throw new TwitchError(401, 'Канал не подключён к Twitch, войдите заново');
    return this.channel.id;
  }

  #refresh() {
    this.#refreshing ??= (async () => {
      try {
        this.channel.setTokens(await refreshTokens(this.channel.tokens.refreshToken));
      } catch (err) {
        // Токен отозван (сменили пароль, отключили приложение) — нужен новый вход
        if (err.status === 400 || err.status === 401) this.channel.setTokens(null);
        throw err;
      } finally {
        this.#refreshing = null;
      }
    })();
    return this.#refreshing;
  }

  async #helix(method, path, { query = {}, body } = {}, retried = false) {
    const token = this.channel.tokens?.accessToken;
    if (!token) throw new TwitchError(401, 'Канал не подключён к Twitch, войдите заново');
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
        await this.#refresh();
      } catch {
        throw new TwitchError(401, 'Доступ к Twitch истёк, войдите заново');
      }
      return this.#helix(method, path, { query, body }, true);
    }
    if (res.status === 204) return null;
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new TwitchError(res.status, data.message || res.statusText);
    return data;
  }

  async getOwnRewards() {
    const { data } = await this.#helix('GET', '/channel_points/custom_rewards', {
      query: { broadcaster_id: this.#me(), only_manageable_rewards: 'true' },
    });
    return data;
  }

  async createReward(fields) {
    const { data } = await this.#helix('POST', '/channel_points/custom_rewards', {
      query: { broadcaster_id: this.#me() },
      body: fields,
    });
    return data[0];
  }

  async updateReward(id, fields) {
    const { data } = await this.#helix('PATCH', '/channel_points/custom_rewards', {
      query: { broadcaster_id: this.#me(), id },
      body: fields,
    });
    return data[0];
  }

  async getUnfulfilledRedemptions(rewardId) {
    const { data } = await this.#helix('GET', '/channel_points/custom_rewards/redemptions', {
      query: { broadcaster_id: this.#me(), reward_id: rewardId, status: 'UNFULFILLED', sort: 'OLDEST', first: '50' },
    });
    return data;
  }

  // FULFILLED — баллы списаны окончательно, CANCELED — баллы возвращаются зрителю
  async setRedemptionStatus(rewardId, redemptionId, status) {
    return this.#helix('PATCH', '/channel_points/custom_rewards/redemptions', {
      query: { broadcaster_id: this.#me(), reward_id: rewardId, id: redemptionId },
      body: { status },
    });
  }

  // true — канал сейчас в эфире
  async isLive() {
    const { data } = await this.#helix('GET', '/streams', { query: { user_id: this.#me() } });
    return data.length > 0;
  }

  async sendChat(message) {
    const me = this.#me();
    return this.#helix('POST', '/chat/messages', {
      body: { broadcaster_id: me, sender_id: me, message: message.slice(0, 500) },
    });
  }

  async subscribe(type, condition, sessionId) {
    return this.#helix('POST', '/eventsub/subscriptions', {
      body: { type, version: '1', condition, transport: { method: 'websocket', session_id: sessionId } },
    });
  }
}
