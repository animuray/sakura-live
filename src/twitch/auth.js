import { env } from '../config.js';

// manage:redemptions — создать награду и подтверждать/возвращать баллы,
// write:chat — отвечать зрителям в чат от имени канала
const SCOPES = ['channel:manage:redemptions', 'user:write:chat'];

export function authorizeUrl(state) {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: env.clientId,
    redirect_uri: env.redirectUri,
    scope: SCOPES.join(' '),
    state,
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

export async function exchangeCode(code) {
  const data = await tokenRequest({ code, grant_type: 'authorization_code', redirect_uri: env.redirectUri });
  const res = await fetch('https://id.twitch.tv/oauth2/validate', {
    headers: { Authorization: `OAuth ${data.access_token}` },
  });
  const info = await res.json();
  if (!res.ok) throw new Error(`Twitch OAuth: ${info.message || res.status}`);
  return {
    userId: info.user_id,
    login: info.login,
    tokens: { accessToken: data.access_token, refreshToken: data.refresh_token },
  };
}

export async function refreshTokens(refreshToken) {
  const data = await tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken });
  return { accessToken: data.access_token, refreshToken: data.refresh_token };
}
