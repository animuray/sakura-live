import crypto from 'node:crypto';
import { env } from '../config.js';
import { load, save } from '../store.js';

// manage:redemptions — создать награду и подтверждать/возвращать баллы,
// write:chat — отвечать зрителям в чат от имени канала
const SCOPES = ['channel:manage:redemptions', 'user:write:chat'];

let tokens = load('tokens', null);
let refreshing = null;
let pendingState = null;

export const getUser = () => tokens && { id: tokens.userId, login: tokens.login };
export const getAccessToken = () => tokens?.accessToken;

export function authorizeUrl() {
  pendingState = crypto.randomUUID();
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: env.clientId,
    redirect_uri: env.redirectUri,
    scope: SCOPES.join(' '),
    state: pendingState,
    force_verify: 'true',
  });
  return `https://id.twitch.tv/oauth2/authorize?${params}`;
}

async function tokenRequest(params) {
  const res = await fetch('https://id.twitch.tv/oauth2/token', {
    method: 'POST',
    body: new URLSearchParams({ client_id: env.clientId, client_secret: env.clientSecret, ...params }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw Object.assign(new Error(`Twitch OAuth: ${data.message || res.status}`), { status: res.status });
  }
  return data;
}

export async function handleCallback({ code, state }) {
  if (!state || state !== pendingState) throw new Error('Устаревшая ссылка входа, попробуйте войти ещё раз');
  pendingState = null;
  const data = await tokenRequest({ code, grant_type: 'authorization_code', redirect_uri: env.redirectUri });
  const res = await fetch('https://id.twitch.tv/oauth2/validate', {
    headers: { Authorization: `OAuth ${data.access_token}` },
  });
  const info = await res.json();
  if (!res.ok) throw new Error(`Twitch OAuth: ${info.message || res.status}`);
  tokens = {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    userId: info.user_id,
    login: info.login,
  };
  save('tokens', tokens);
  return getUser();
}

export function refresh() {
  refreshing ??= (async () => {
    try {
      const data = await tokenRequest({ grant_type: 'refresh_token', refresh_token: tokens.refreshToken });
      tokens = { ...tokens, accessToken: data.access_token, refreshToken: data.refresh_token };
      save('tokens', tokens);
    } catch (err) {
      // Токен отозван (сменили пароль, отключили приложение) — нужен новый вход
      if (err.status === 400 || err.status === 401) logout();
      throw err;
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

export function logout() {
  tokens = null;
  save('tokens', null);
}
