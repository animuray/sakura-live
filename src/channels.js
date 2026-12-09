import { EventEmitter } from 'node:events';
import { Channel } from './channel.js';
import { env } from './config.js';
import { listDirs } from './store.js';

const channels = new Map();

// 'created' (channel) — чтобы сервер подписался на изменения нового канала
export const events = new EventEmitter();

export const get = (id) => channels.get(id) ?? null;

export function getOrCreate(id) {
  let channel = channels.get(id);
  if (!channel) {
    channel = new Channel(id);
    channels.set(id, channel);
    events.emit('created', channel);
  }
  return channel;
}

export function byPlayerKey(key) {
  for (const channel of channels.values()) if (channel.playerKey === key) return channel;
  return null;
}

export function anyHasVideo(videoId) {
  for (const channel of channels.values()) if (channel.queue.hasVideo(videoId)) return true;
  return false;
}

// При старте поднимаем сохранённые каналы из ALLOWED_CHANNELS — заказы принимаются, даже если панель никто не открыл
export function loadAll() {
  for (const id of listDirs('channels')) {
    const channel = getOrCreate(id);
    if (env.isAllowed(channel.login)) channel.start();
    else channel.log.info('Канала нет в ALLOWED_CHANNELS — заказы не принимаются');
  }
}
