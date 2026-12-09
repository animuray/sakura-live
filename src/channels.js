import { EventEmitter } from 'node:events';
import { Channel } from './channel.js';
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

// При старте поднимаем все сохранённые каналы — заказы принимаются, даже если панель никто не открыл
export function loadAll() {
  for (const id of listDirs('channels')) getOrCreate(id).start();
}
