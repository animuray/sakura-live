import { EventEmitter } from 'node:events';
import { settings } from '../config.js';
import * as log from '../log.js';
import { queue } from '../queue.js';
import { handleRedemption } from '../requests.js';
import { load, save } from '../store.js';
import * as api from './api.js';
import * as auth from './auth.js';
import { EventSubClient } from './eventsub.js';

const REDEMPTION_ADD = 'channel.channel_points_custom_reward_redemption.add';
const REDEMPTION_UPDATE = 'channel.channel_points_custom_reward_redemption.update';

export const events = new EventEmitter();
export const status = { eventsub: 'stopped', reward: null, error: null };

function setStatus(patch) {
  Object.assign(status, patch);
  events.emit('change');
}

const pickReward = (r) => ({ id: r.id, title: r.title, cost: r.cost, paused: r.is_paused });

function describe(err) {
  if (err.status === 403 && /partner|affiliate/i.test(err.message)) {
    return 'Баллы канала доступны только компаньонам и партнёрам Twitch. ' +
      'Пока их нет, проверить заказы можно через «Тестовый заказ» в панели';
  }
  if (/DUPLICATE/i.test(err.message)) {
    return `На канале уже есть награда «${settings.rewardTitle}», созданная вручную. ` +
      'Удалите её в панели Twitch или задайте другое название в настройках';
  }
  return err.message;
}

const eventsub = new EventSubClient(async (sessionId) => {
  const condition = { broadcaster_user_id: auth.getUser().id };
  await api.subscribe(REDEMPTION_ADD, condition, sessionId);
  await api.subscribe(REDEMPTION_UPDATE, condition, sessionId);
});

eventsub.on('status', (value) => {
  if (value === 'connected') log.info('Подключено к Twitch, ждём заказы');
  setStatus({ eventsub: value, ...(value === 'connected' && { error: null }) });
});
eventsub.on('error', (err) => {
  log.error(`EventSub: ${describe(err)}`);
  setStatus({ error: describe(err) });
  if (err.status === 401) eventsub.stop();
});
eventsub.on('revoked', (sub) => log.warn(`Twitch отозвал подписку ${sub.type}: ${sub.status}`));
eventsub.on('notification', (type, event) => {
  if (event.reward.id !== status.reward?.id) return;
  if (type === REDEMPTION_ADD) handleRedemption(event);
  // Модератор вернул баллы или отметил заказ в очереди наград Twitch — убираем трек
  if (type === REDEMPTION_UPDATE && event.status !== 'UNFULFILLED') queue.removeByRedemption(event.id);
});

// Twitch разрешает менять статус заказов только у наград, созданных этим же приложением,
// поэтому награду создаём сами, а не используем сделанную вручную
async function ensureReward() {
  const rewards = await api.getOwnRewards();
  const savedId = load('reward', null)?.id;
  let reward = rewards.find((r) => r.id === savedId) ?? rewards.find((r) => r.title === settings.rewardTitle);
  if (!reward) {
    reward = await api.createReward({
      title: settings.rewardTitle,
      cost: settings.rewardCost,
      prompt: settings.rewardPrompt,
      is_user_input_required: true,
      should_redemptions_skip_request_queue: false,
    });
    log.info(`Создана награда «${reward.title}» за ${reward.cost} баллов`);
  } else if (reward.should_redemptions_skip_request_queue || !reward.is_user_input_required || !reward.is_enabled) {
    reward = await api.updateReward(reward.id, {
      is_enabled: true,
      is_user_input_required: true,
      should_redemptions_skip_request_queue: false,
    });
  }
  save('reward', { id: reward.id });
  setStatus({ reward: pickReward(reward) });
}

// EventSub не присылает события, случившиеся пока программа была выключена
async function catchUp() {
  const pending = (await api.getUnfulfilledRedemptions(status.reward.id)).filter((r) => !queue.hasRedemption(r.id));
  if (!pending.length) return;
  log.info(`Найдено заказов, сделанных пока программа была выключена: ${pending.length}`);
  for (const r of pending) handleRedemption(r);
}

let starting = null;

export function start() {
  starting ??= run().finally(() => { starting = null; });
  return starting;
}

async function run() {
  if (!auth.getUser()) return;
  setStatus({ error: null });
  try {
    await ensureReward();
  } catch (err) {
    log.error(`Награда: ${describe(err)}`);
    setStatus({ error: describe(err) });
    return;
  }
  eventsub.start();
  try {
    await catchUp();
  } catch (err) {
    log.warn(`Не удалось получить пропущенные заказы: ${err.message}`);
  }
}

export function logout() {
  eventsub.stop();
  auth.logout();
  setStatus({ reward: null, error: null });
  log.info('Вы вышли из Twitch');
}

export async function setRequestsOpen(open) {
  if (!status.reward) throw new Error('Награда ещё не создана — войдите в Twitch');
  const reward = await api.updateReward(status.reward.id, { is_paused: !open });
  setStatus({ reward: pickReward(reward) });
  log.info(open ? 'Заказы открыты' : 'Заказы на паузе');
}

export async function applyRewardSettings() {
  if (!status.reward) return;
  try {
    const reward = await api.updateReward(status.reward.id, {
      title: settings.rewardTitle,
      cost: settings.rewardCost,
      prompt: settings.rewardPrompt,
    });
    setStatus({ reward: pickReward(reward) });
  } catch (err) {
    throw new Error(`Twitch не принял настройки награды: ${describe(err)}`);
  }
}
