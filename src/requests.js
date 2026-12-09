import crypto from 'node:crypto';
import { settings } from './config.js';
import * as log from './log.js';
import { queue } from './queue.js';
import * as api from './twitch/api.js';
import * as youtube from './youtube.js';
import { RequestError } from './youtube.js';

const PLAYER_ERRORS = {
  2: 'неверный идентификатор видео',
  5: 'ошибка HTML5-плеера',
  100: 'видео удалено или скрыто',
  101: 'автор запретил встраивание',
  150: 'автор запретил встраивание',
  153: 'YouTube отклонил плеер (проверьте, что источник открыт по адресу http://localhost)',
};

export const formatDuration = (sec) => {
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60));
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${mm.padStart(2, '0')}:${ss}` : `${mm}:${ss}`;
};

function chat(message) {
  if (!settings.chatReplies) return;
  api.sendChat(message).catch((err) => log.warn(`Не удалось написать в чат: ${err.message}`));
}

async function setStatus(track, status) {
  try {
    await api.setRedemptionStatus(track.rewardId, track.redemptionId, status);
  } catch (err) {
    log.warn(`Не удалось ${status === 'CANCELED' ? 'вернуть баллы' : 'подтвердить заказ'}: ${err.message}`);
  }
}

function checkVideo(video, { ignoreDuration = false } = {}) {
  if (video.live) throw new RequestError('прямые трансляции заказывать нельзя');
  if (video.embeddable === false) throw new RequestError('автор запретил воспроизводить это видео на сторонних сайтах');
  if (!ignoreDuration && settings.maxDurationSec && video.durationSec > settings.maxDurationSec) {
    throw new RequestError(`трек длиннее ${formatDuration(settings.maxDurationSec)} (${formatDuration(video.durationSec)})`);
  }
}

async function resolve(input, options) {
  const text = input.trim();
  if (!text) throw new RequestError('нужна ссылка на YouTube или название трека');

  const videoId = youtube.parseVideoId(text);
  if (videoId) {
    const video = await youtube.getVideo(videoId);
    if (!video) throw new RequestError('видео не найдено');
    checkVideo(video, options);
    return video;
  }
  if (/https?:\/\//i.test(text)) throw new RequestError('поддерживаются только ссылки на YouTube');

  // По названию берём первый подходящий результат, проверяя не больше трёх
  let lastError = new RequestError(`ничего не нашлось по запросу «${text}»`);
  let checked = 0;
  for (const candidate of await youtube.search(text)) {
    try {
      checkVideo(candidate, options);
      const video = candidate.embeddable === null ? await youtube.getVideo(candidate.videoId) : candidate;
      if (!video) continue;
      checkVideo(video, options);
      return { ...candidate, ...video, durationSec: video.durationSec ?? candidate.durationSec };
    } catch (err) {
      if (!(err instanceof RequestError)) throw err;
      lastError = err;
      if (++checked >= 3) break;
    }
  }
  throw lastError;
}

const pickTrack = (v) => ({ videoId: v.videoId, title: v.title, author: v.author, durationSec: v.durationSec });

const handled = new Set();
let chain = Promise.resolve();

// Заказы обрабатываются строго по одному, иначе два одновременных заказа
// одного зрителя могли бы обойти лимит на человека
export function handleRedemption(redemption) {
  const result = chain.then(() => processRedemption(redemption));
  chain = result.catch((err) => log.error(err.stack || err.message));
  return result;
}

async function processRedemption(r) {
  if (handled.has(r.id) || queue.hasRedemption(r.id)) return;
  handled.add(r.id);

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
    video = await resolve(r.user_input ?? '');
    if (queue.hasVideo(video.videoId)) throw new RequestError(`«${video.title}» уже в очереди`);
  } catch (err) {
    const reason = err instanceof RequestError ? err.message : 'не получилось обработать заказ';
    if (err instanceof RequestError) log.warn(`${prefix}отклонён заказ ${requester.name} («${r.user_input}»): ${reason}`);
    else log.error(`${prefix}ошибка при заказе от ${requester.name}: ${err.message}`);
    const reply = `@${requester.name} ${reason}. Баллы возвращены`;
    if (!r.test) {
      await setStatus(ticket, 'CANCELED');
      chat(reply);
    }
    return { accepted: false, reply };
  }

  const position = queue.add({ ...pickTrack(video), ...ticket, requester });
  log.info(`${prefix}${requester.name} заказал «${video.title}»`);
  const reply = `@${requester.name} «${video.title}» — ${position === 0 ? 'уже играет' : `#${position} в очереди`}`;
  if (!r.test) chat(reply);
  return { accepted: true, reply };
}

export function testRedemption({ name, input }) {
  const viewer = String(name ?? '').trim() || 'зритель';
  return handleRedemption({
    id: `test-${crypto.randomUUID()}`,
    user_id: `test-${viewer.toLowerCase()}`,
    user_login: viewer.toLowerCase(),
    user_name: viewer,
    user_input: String(input ?? ''),
    reward: { id: 'test' },
    test: true,
  });
}

export async function addManual(input) {
  const video = await resolve(input, { ignoreDuration: true });
  const position = queue.add({ ...pickTrack(video), requester: null });
  log.info(`Стример добавил «${video.title}»`);
  return { position };
}

queue.on('finished', (track, outcome, detail) => {
  if (outcome === 'failed') {
    log.warn(`«${track.title}» не воспроизводится: ${PLAYER_ERRORS[detail] ?? `ошибка ${detail}`}`);
  }
  if (!track.redemptionId || track.test || outcome === 'external') return;

  const refund = outcome === 'removed' || outcome === 'failed' || (outcome === 'skipped' && settings.refundOnSkip);
  setStatus(track, refund ? 'CANCELED' : 'FULFILLED');
  if (outcome === 'failed') chat(`@${track.requester.name} «${track.title}» не удалось воспроизвести на стриме. Баллы возвращены`);
  if (outcome === 'removed') chat(`@${track.requester.name} «${track.title}» убран из очереди. Баллы возвращены`);
});
