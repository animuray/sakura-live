import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { settings } from './config.js';
import { load, save } from './store.js';

// Очередь — единственный источник правды. Плеер в OBS только отражает её состояние.
// Событие 'finished' (track, outcome) сообщает, чем закончился трек:
// played | skipped | removed | failed | external (статус заказа сменили в Twitch)
class Queue extends EventEmitter {
  #savedAt = 0;

  constructor() {
    super();
    const saved = load('queue', {});
    this.current = saved.current ?? null;
    this.items = saved.items ?? [];
    this.paused = saved.paused ?? false;
    this.position = saved.position ?? 0;
  }

  snapshot() {
    return { current: this.current, items: this.items, paused: this.paused, position: this.position };
  }

  #save() {
    this.#savedAt = Date.now();
    save('queue', this.snapshot());
  }

  #changed() {
    this.#save();
    this.emit('change');
  }

  #all() {
    return this.current ? [this.current, ...this.items] : this.items;
  }

  hasRedemption(redemptionId) {
    return this.#all().some((t) => t.redemptionId === redemptionId);
  }

  hasVideo(videoId) {
    return this.#all().some((t) => t.videoId === videoId);
  }

  countByUser(userId) {
    return this.#all().filter((t) => t.requester?.id === userId).length;
  }

  // Возвращает 0, если трек сразу заиграл, иначе номер в очереди
  add(track) {
    const item = { ...track, id: crypto.randomUUID(), addedAt: Date.now() };
    this.items.push(item);
    if (!this.current) this.#startNext();
    else this.#changed();
    return this.current.id === item.id ? 0 : this.items.length;
  }

  #startNext() {
    this.current = this.items.shift() ?? null;
    this.position = 0;
    this.#changed();
  }

  #finishCurrent(outcome, detail) {
    const track = this.current;
    if (!track) return;
    this.current = null;
    this.emit('finished', track, outcome, detail);
    this.#startNext();
  }

  skip() {
    this.#finishCurrent('skipped');
  }

  ended(trackId) {
    if (this.current?.id === trackId) this.#finishCurrent('played');
  }

  failed(trackId, code) {
    if (this.current?.id === trackId) this.#finishCurrent('failed', code);
  }

  remove(trackId, outcome = 'removed') {
    if (this.current?.id === trackId) return this.#finishCurrent(outcome);
    const index = this.items.findIndex((t) => t.id === trackId);
    if (index === -1) return;
    const [track] = this.items.splice(index, 1);
    this.emit('finished', track, outcome);
    this.#changed();
  }

  removeByRedemption(redemptionId) {
    const track = this.#all().find((t) => t.redemptionId === redemptionId);
    if (track) this.remove(track.id, 'external');
  }

  move(trackId, delta) {
    const from = this.items.findIndex((t) => t.id === trackId);
    const to = from + delta;
    if (from === -1 || to < 0 || to >= this.items.length) return;
    const [track] = this.items.splice(from, 1);
    this.items.splice(to, 0, track);
    this.#changed();
  }

  setPaused(paused) {
    this.paused = paused;
    this.#changed();
  }

  setProgress(trackId, position, duration) {
    const track = this.current;
    if (track?.id !== trackId || !Number.isFinite(position)) return;
    this.position = position;
    if (!track.durationSec && duration > 0) {
      track.durationSec = Math.round(duration);
      this.#changed();
    }
    this.emit('progress', { trackId, position, duration: track.durationSec });
    // Страховка для роликов, длительность которых не удалось узнать заранее
    if (track.redemptionId && settings.maxDurationSec && position >= settings.maxDurationSec) {
      this.#finishCurrent('played');
    } else if (Date.now() - this.#savedAt > 10_000) {
      this.#save();
    }
  }
}

export const queue = new Queue();
