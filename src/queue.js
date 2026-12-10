import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { load, save } from './store.js';

// Очередь канала — единственный источник правды. Плеер в OBS только отражает её состояние.
// Событие 'finished' (track, outcome, detail) сообщает, чем закончился трек:
// played | skipped | removed | failed | unplayed (стрим закончился) | external (статус заказа сменили в Twitch)
export class Queue extends EventEmitter {
  #savedAt = 0;
  // Когда плеер последний раз сообщал позицию — по нему сервер замечает, что трек не играет
  progressAt = Date.now();

  constructor(storeKey, getSettings) {
    super();
    this.storeKey = storeKey;
    this.getSettings = getSettings;
    const saved = load(storeKey, {});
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
    save(this.storeKey, this.snapshot());
  }

  #changed() {
    this.#save();
    this.emit('change');
  }

  all() {
    return this.current ? [this.current, ...this.items] : this.items;
  }

  has(trackId) {
    return this.all().some((t) => t.id === trackId);
  }

  hasRedemption(redemptionId) {
    return this.all().some((t) => t.redemptionId === redemptionId);
  }

  hasVideo(videoId) {
    return this.all().some((t) => t.videoId === videoId);
  }

  countByUser(userId) {
    return this.all().filter((t) => t.requester?.id === userId).length;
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
    this.progressAt = Date.now();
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

  failed(trackId, detail) {
    if (this.current?.id === trackId) this.#finishCurrent('failed', detail);
  }

  remove(trackId, outcome = 'removed', detail) {
    if (this.current?.id === trackId) return this.#finishCurrent(outcome, detail);
    const index = this.items.findIndex((t) => t.id === trackId);
    if (index === -1) return;
    const [track] = this.items.splice(index, 1);
    this.emit('finished', track, outcome, detail);
    this.#changed();
  }

  // Убирает все треки, подходящие под условие (текущий тоже), и сообщает о каждом
  removeWhere(predicate, outcome, detail) {
    const removed = this.items.filter(predicate);
    if (!removed.length && !(this.current && predicate(this.current))) return 0;
    this.items = this.items.filter((t) => !predicate(t));
    for (const track of removed) this.emit('finished', track, outcome, detail);
    if (this.current && predicate(this.current)) {
      this.#finishCurrent(outcome, detail);
      return removed.length + 1;
    }
    this.#changed();
    return removed.length;
  }

  touchProgress() {
    this.progressAt = Date.now();
  }

  removeByRedemption(redemptionId) {
    const track = this.all().find((t) => t.redemptionId === redemptionId);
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
    this.progressAt = Date.now();
    this.#changed();
  }

  setProgress(trackId, position, duration) {
    const track = this.current;
    if (track?.id !== trackId || !Number.isFinite(position)) return;
    this.position = position;
    this.progressAt = Date.now();
    if (!track.durationSec && duration > 0) {
      track.durationSec = Math.round(duration);
      this.#changed();
    }
    this.emit('progress', { trackId, position, duration: track.durationSec });
    // Страховка для роликов, длительность которых не удалось узнать заранее
    const { maxDurationSec } = this.getSettings();
    if (track.redemptionId && maxDurationSec && position >= maxDurationSec) {
      this.#finishCurrent('played');
    } else if (Date.now() - this.#savedAt > 10_000) {
      this.#save();
    }
  }
}
