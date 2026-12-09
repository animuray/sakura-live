import crypto from 'node:crypto';
import { load, save } from './store.js';

// Год, и каждое открытие панели продлевает срок — пока пользуетесь, заново входить не нужно
export const MAX_AGE_SEC = 365 * 24 * 3600;

// В файле храним только хэш токена: утечка data/ не даёт войти в чужую панель
const hash = (sid) => crypto.createHash('sha256').update(sid).digest('hex');
const sessions = new Map(Object.entries(load('sessions', {})));

const persist = () => save('sessions', Object.fromEntries(sessions));

export function create(channelId) {
  const sid = crypto.randomBytes(24).toString('base64url');
  sessions.set(hash(sid), { channelId, expires: Date.now() + MAX_AGE_SEC * 1000 });
  persist();
  return sid;
}

export function channelIdOf(sid) {
  if (!sid) return null;
  const session = sessions.get(hash(sid));
  if (!session) return null;
  if (session.expires < Date.now()) {
    sessions.delete(hash(sid));
    persist();
    return null;
  }
  return session.channelId;
}

export function renew(sid) {
  const session = sid && sessions.get(hash(sid));
  if (!session) return;
  const expires = Date.now() + MAX_AGE_SEC * 1000;
  // Пишем на диск не чаще раза в сутки
  if (expires - session.expires < 24 * 3600 * 1000) return;
  session.expires = expires;
  persist();
}

export function destroy(sid) {
  if (sid && sessions.delete(hash(sid))) persist();
}

export function destroyForChannel(channelId) {
  for (const [key, session] of sessions) if (session.channelId === channelId) sessions.delete(key);
  persist();
}
