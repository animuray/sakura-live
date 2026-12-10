import crypto from 'node:crypto';
import * as youtube from './youtube.js';
import { RequestError } from './youtube.js';

const PLAYER_ERRORS = {
  1: 'воспроизведение прервано',
  2: 'ошибка сети при загрузке трека',
  3: 'файл трека повреждён',
  4: 'сервер не смог отдать трек',
  stalled: 'плеер на стриме так и не начал его играть',
  'no-player': 'плеер на стриме не подключён',
};

export const formatDuration = (sec) => {
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60));
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${mm.padStart(2, '0')}:${ss}` : `${mm}:${ss}`;
};

function checkVideo(video, settings, { ignoreDuration = false } = {}) {
  if (video.live) throw new RequestError('прямые трансляции заказывать нельзя');
  if (!ignoreDuration && settings.maxDurationSec && video.durationSec > settings.maxDurationSec) {
    throw new RequestError(`трек длиннее ${formatDuration(settings.maxDurationSec)} (${formatDuration(video.durationSec)})`);
  }
}

// Принимаем только ссылку на конкретный ролик: поиск по названию слишком часто находит не то
async function resolve(input, settings, options) {
  const text = input.trim();
  const videoId = youtube.parseVideoId(text);
  if (!videoId) {
    if (/youtu\.?be/i.test(text)) throw new RequestError('нужна ссылка на конкретный трек, а не на плейлист или канал');
    if (/https?:\/\//i.test(text)) throw new RequestError('поддерживаются только ссылки на YouTube');
    throw new RequestError('пришли ссылку на трек с YouTube, по названию заказать нельзя');
  }
  const video = await youtube.getVideo(videoId);
  checkVideo(video, settings, options);
  return video;
}

const pickTrack = (v) => ({ videoId: v.videoId, title: v.title, author: v.author, durationSec: v.durationSec });

// Заказы канала: проверка, постановка в очередь, подтверждение или возврат баллов
export class RequestProcessor {
  #handled = new Set();
  #chain = Promise.resolve();

  constructor(channel) {
    this.channel = channel;
    channel.queue.on('finished', (track, outcome, detail) => this.#onFinished(track, outcome, detail));
  }

  get #log() {
    return this.channel.log;
  }

  #chat(message) {
    if (!this.channel.settings.chatReplies) return;
    this.channel.api.sendChat(message).catch((err) => this.#log.warn(`Не удалось написать в чат: ${err.message}`));
  }

  async #setStatus(track, status) {
    try {
      await this.channel.api.setRedemptionStatus(track.rewardId, track.redemptionId, status);
    } catch (err) {
      this.#log.warn(`Не удалось ${status === 'CANCELED' ? 'вернуть баллы' : 'подтвердить заказ'}: ${err.message}`);
    }
  }

  // Заказы обрабатываются строго по одному, иначе два одновременных заказа
  // одного зрителя могли бы обойти лимит на человека
  handle(redemption) {
    const result = this.#chain.then(() => this.#process(redemption));
    this.#chain = result.catch((err) => this.#log.error(err.stack || err.message));
    return result;
  }

  test({ name, input }) {
    const viewer = String(name ?? '').trim().slice(0, 25) || 'зритель';
    return this.handle({
      id: `test-${crypto.randomUUID()}`,
      user_id: `test-${viewer.toLowerCase()}`,
      user_login: viewer.toLowerCase(),
      user_name: viewer,
      user_input: String(input ?? ''),
      reward: { id: 'test' },
      test: true,
    });
  }

  async #process(r) {
    const { queue, settings } = this.channel;
    if (this.#handled.has(r.id) || queue.hasRedemption(r.id)) return;
    this.#handled.add(r.id);

    const requester = { id: r.user_id, login: r.user_login, name: r.user_name };
    // Тестовый заказ проходит те же проверки, но не трогает баллы и чат
    const ticket = { rewardId: r.reward.id, redemptionId: r.id, ...(r.test && { test: true }) };
    const prefix = r.test ? 'Тест: ' : '';
    let video;
    try {
      if (queue.items.length >= settings.maxQueue) throw new RequestError('очередь заполнена, попробуй чуть позже');
      const mine = queue.countByUser(requester.id);
      if (settings.perUserLimit && mine >= settings.perUserLimit) {
        throw new RequestError(`у тебя уже ${mine} в очереди, дождись их`);
      }
      video = await resolve(r.user_input ?? '', settings);
      if (queue.hasVideo(video.videoId)) throw new RequestError(`«${video.title}» уже в очереди`);
    } catch (err) {
      const reason = err instanceof RequestError ? err.message : 'не получилось обработать заказ';
      if (err instanceof RequestError) this.#log.warn(`${prefix}отклонён заказ ${requester.name} («${r.user_input}»): ${reason}`);
      else this.#log.error(`${prefix}ошибка при заказе от ${requester.name}: ${err.message}`);
      if (err.serverIssue) this.#log.error(err.serverIssue);
      const reply = `@${requester.name} ${reason}. Баллы возвращены`;
      if (!r.test) {
        await this.#setStatus(ticket, 'CANCELED');
        this.#chat(reply);
      }
      return { accepted: false, reply };
    }

    const position = queue.add({ ...pickTrack(video), ...ticket, requester });
    this.#log.info(`${prefix}${requester.name} заказал «${video.title}»`);
    const reply = `@${requester.name} «${video.title}» — ${position === 0 ? 'уже играет' : `#${position} в очереди`}`;
    if (!r.test) this.#chat(reply);
    return { accepted: true, reply };
  }

  async addManual(input) {
    const video = await resolve(String(input ?? ''), this.channel.settings, { ignoreDuration: true });
    const position = this.channel.queue.add({ ...pickTrack(video), requester: null });
    this.#log.info(`Стример добавил «${video.title}»`);
    return { position };
  }

  #onFinished(track, outcome, detail) {
    if (outcome === 'failed') {
      this.#log.warn(`«${track.title}» не воспроизводится: ${PLAYER_ERRORS[detail] ?? detail ?? 'неизвестная ошибка'}`);
    }
    if (!track.redemptionId || track.test || outcome === 'external') return;

    const refund = outcome === 'removed' || outcome === 'failed' || outcome === 'unplayed' ||
      (outcome === 'skipped' && this.channel.settings.refundOnSkip);
    this.#setStatus(track, refund ? 'CANCELED' : 'FULFILLED');
    const name = track.requester.name;
    if (outcome === 'failed') this.#chat(`@${name} «${track.title}» не удалось воспроизвести на стриме. Баллы возвращены`);
    if (outcome === 'unplayed') this.#chat(`@${name} стрим закончился, «${track.title}» не успел прозвучать. Баллы возвращены`);
    if (outcome === 'removed') this.#chat(`@${name} «${track.title}» убран из очереди. Баллы возвращены`);
  }
}
