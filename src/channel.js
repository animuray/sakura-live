import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { DEFAULT_SETTINGS, LEGACY_PROMPTS, env, mergeSettings } from './config.js';
import { ChannelLog } from './log.js';
import * as media from './media.js';
import { Queue } from './queue.js';
import { RequestProcessor } from './requests.js';
import { load, save } from './store.js';
import { TwitchApi } from './twitch/api.js';
import { EventSubClient } from './twitch/eventsub.js';
import { ValorantTracker } from './valorant.js';

const REDEMPTION_ADD = 'channel.channel_points_custom_reward_redemption.add';
const REDEMPTION_UPDATE = 'channel.channel_points_custom_reward_redemption.update';
const STREAM_ONLINE = 'stream.online';
const STREAM_OFFLINE = 'stream.offline';
// Плеер подключён, но трек не играет столько времени — считаем, что он не воспроизводится
const STALL_MS = 2 * 60_000;
// Стрим идёт, а плеера в OBS нет столько времени — заказы не прозвучат
const NO_PLAYER_MS = 3 * 60_000;
// Стрим пропал из эфира: ждём столько, вдруг это обрыв и OBS сейчас переподключится
const OFFLINE_GRACE_MS = 5 * 60_000;
const isRequest = (track) => Boolean(track.redemptionId && !track.test);
const PREFETCH_AHEAD = 2;

const newPlayerKey = () => crypto.randomBytes(16).toString('hex');
const pickReward = (r) => ({ id: r.id, title: r.title, cost: r.cost, paused: r.is_paused });

// Один канал Twitch: настройки, очередь, награда, подключение к EventSub и плееры в OBS.
// Событие 'change' — изменилось то, что видно в панели; 'progress' — позиция трека.
export class Channel extends EventEmitter {
  #starting = null;
  // audio и video — плееры для стрима, monitor — плеер для наушников (в стрим не идёт)
  #players = { audio: 0, video: 0, monitor: 0 };
  #prefetching = new Set();
  #noPlayerSince = null;
  #offlineTimer = null;

  constructor(id) {
    super();
    this.id = id;
    this.base = `channels/${id}`;
    this.profile = load(`${this.base}/profile`, {});
    this.profile.playerKey ??= newPlayerKey();
    this.#saveProfile();
    const saved = load(`${this.base}/settings`, {});
    this.settings = { ...DEFAULT_SETTINGS, ...saved };
    if (LEGACY_PROMPTS.includes(this.settings.rewardPrompt)) this.settings.rewardPrompt = DEFAULT_SETTINGS.rewardPrompt;
    // Раньше была одна громкость на всё — берём её как стартовую для наушников
    if (saved.monitorVolume === undefined && saved.volume !== undefined) this.settings.monitorVolume = saved.volume;
    this.status = { eventsub: 'stopped', reward: null, error: null, live: null };

    this.log = new ChannelLog(() => this.login);
    this.queue = new Queue(`${this.base}/queue`, () => this.settings);
    this.api = new TwitchApi(this);
    this.requests = new RequestProcessor(this);
    this.valorant = new ValorantTracker(this);
    this.eventsub = new EventSubClient((sessionId) => this.#subscribe(sessionId));

    this.log.on('entry', () => this.emit('change'));
    this.queue.on('change', () => {
      this.emit('change');
      this.#prefetch();
    });
    this.queue.on('progress', (progress) => this.emit('progress', progress));
    this.#wireEventSub();
    setInterval(() => this.#watchdog(), 15_000);
  }

  get login() {
    return this.profile.login || this.id;
  }

  get tokens() {
    return this.profile.tokens ?? null;
  }

  get playerKey() {
    return this.profile.playerKey;
  }

  get playerCount() {
    return this.#players.audio + this.#players.video;
  }

  get monitorCount() {
    return this.#players.monitor;
  }

  #saveProfile() {
    save(`${this.base}/profile`, this.profile);
  }

  #setStatus(patch) {
    Object.assign(this.status, patch);
    this.emit('change');
  }

  snapshot() {
    return {
      channel: { id: this.id, login: this.login },
      queue: this.queue.snapshot(),
      settings: this.settings,
      twitch: { ...this.status, connected: Boolean(this.tokens) },
      players: this.playerCount,
      monitors: this.monitorCount,
      log: this.log.entries,
      playerUrl: `${env.publicUrl}/player/${this.playerKey}`,
      valorant: this.valorant.snapshot(),
      valorantUrl: `${env.publicUrl}/overlay/valorant/${this.playerKey}`,
    };
  }

  // Ссылка на плеер видна в OBS, поэтому плееру отдаём только очередь и громкость наушников
  playerSnapshot() {
    // volume: 100 — для плееров, открытых в OBS до появления отдельной громкости наушников:
    // их старый код ставит громкость из этого поля и без него не начинает играть
    return { queue: this.queue.snapshot(), settings: { monitorVolume: this.settings.monitorVolume, volume: 100 } };
  }

  updateSettings(patch) {
    this.settings = mergeSettings(this.settings, patch);
    save(`${this.base}/settings`, this.settings);
    this.emit('change');
  }

  regeneratePlayerKey() {
    this.profile.playerKey = newPlayerKey();
    this.#saveProfile();
    this.log.info('Ссылка на плеер изменена — вставьте новую в OBS');
  }

  // ---------- плееры и загрузка треков ----------

  playerConnected(kind) {
    this.#players[kind]++;
    if (kind !== 'monitor') this.queue.touchProgress();
    this.log.info({ video: 'Плеер (видео) подключился', monitor: 'Плеер для наушников подключился' }[kind] ?? 'Плеер подключился');
    this.#prefetch();
  }

  playerDisconnected(kind) {
    this.#players[kind]--;
    this.log.info(kind === 'monitor' ? 'Плеер для наушников отключился' : 'Плеер отключился');
  }

  // Заранее качаем текущий и пару следующих треков в тех форматах, которые нужны подключённым плеерам.
  // Если трек скачать не удалось — убираем его из очереди с возвратом баллов, не дожидаясь его очереди.
  #prefetch() {
    const kinds = new Set(['audio']); // звук нужен всегда: его играют и плеер для стрима, и наушники
    if (this.#players.video > 0) kinds.add('video');
    for (const track of this.queue.all().slice(0, PREFETCH_AHEAD + 1)) {
      for (const kind of kinds) {
        const key = `${track.id}.${kind}`;
        if (this.#prefetching.has(key)) continue;
        this.#prefetching.add(key);
        media.ensure(track.videoId, kind)
          .catch((err) => {
            if (!this.queue.has(track.id)) return;
            if (err.serverIssue) this.log.error(err.serverIssue);
            this.queue.remove(track.id, 'failed', err.message);
          })
          .finally(() => this.#prefetching.delete(key));
      }
    }
  }

  // Страховка: заказ, который так и не прозвучит, снимаем с возвратом баллов, а не держим вечно
  #watchdog() {
    const { current, paused } = this.queue;
    const streamPlayers = this.#players.audio + this.#players.video;
    if (streamPlayers > 0 || !this.status.live) this.#noPlayerSince = null;
    if (!current || paused) return;

    if (streamPlayers > 0) {
      // Трек ещё скачивается — у загрузки свой предел времени
      if (media.isDownloading(current.videoId)) return this.queue.touchProgress();
      if (Date.now() - this.queue.progressAt > STALL_MS) {
        this.log.error(`Плеер на стриме не играет «${current.title}» больше 2 минут — снимаю трек`);
        this.queue.failed(current.id, 'stalled');
      }
      return;
    }
    if (!this.status.live || !this.queue.all().some(isRequest)) return;
    this.#noPlayerSince ??= Date.now();
    if (Date.now() - this.#noPlayerSince < NO_PLAYER_MS) return;
    const count = this.queue.removeWhere(isRequest, 'failed', 'no-player');
    this.log.error(`Стрим идёт, а плеер в OBS не подключён больше 3 минут — заказы сняты с возвратом баллов: ${count}`);
    this.#noPlayerSince = null;
  }

  #setLive(live) {
    clearTimeout(this.#offlineTimer);
    if (live === this.status.live) return;
    this.#setStatus({ live });
    if (live !== false) return;
    // Неигравшие заказы возвращаем, только если стрим не вернулся за несколько минут
    this.#offlineTimer = setTimeout(() => {
      const count = this.queue.removeWhere(isRequest, 'unplayed');
      if (count) this.log.info(`Стрим закончился — неигравшие заказы сняты с возвратом баллов: ${count}`);
    }, OFFLINE_GRACE_MS);
  }

  // ---------- Twitch ----------

  setTokens(tokens) {
    this.profile.tokens = tokens;
    this.#saveProfile();
    if (!tokens) {
      this.eventsub.stop();
      this.#setStatus({ error: 'Доступ к Twitch отозван — войдите заново' });
    }
  }

  connect({ login, tokens }) {
    this.profile.login = login;
    this.setTokens(tokens);
    return this.start();
  }

  disconnect() {
    this.eventsub.stop();
    this.valorant.stop();
    this.profile.tokens = null;
    this.#saveProfile();
    this.#setStatus({ reward: null, error: null });
    this.log.info('Канал отключён от Twitch');
  }

  #describe(err) {
    if (err.status === 403 && /partner|affiliate/i.test(err.message)) {
      return 'Баллы канала доступны только компаньонам и партнёрам Twitch. ' +
        'Пока их нет, проверить заказы можно через «Тестовый заказ»';
    }
    if (/DUPLICATE/i.test(err.message)) {
      return `На канале уже есть награда «${this.settings.rewardTitle}», созданная вручную. ` +
        'Удалите её в панели Twitch или задайте другое название в настройках';
    }
    return err.message;
  }

  #wireEventSub() {
    this.eventsub.on('status', (value) => {
      if (value === 'connected') this.log.info('Подключено к Twitch, ждём заказы');
      this.#setStatus({ eventsub: value, ...(value === 'connected' && { error: null }) });
    });
    this.eventsub.on('error', (err) => {
      this.log.error(`EventSub: ${this.#describe(err)}`);
      this.#setStatus({ error: this.#describe(err) });
      if (err.status === 401) this.eventsub.stop();
    });
    this.eventsub.on('revoked', (sub) => this.log.warn(`Twitch отозвал подписку ${sub.type}: ${sub.status}`));
    this.eventsub.on('notification', (type, event) => {
      if (type === STREAM_ONLINE) {
        this.log.info('Стрим начался');
        this.#setLive(true);
        if (this.valorant.config.enabled) this.valorant.resetSession('Стрим начался — новая сессия Valorant');
        return;
      }
      if (type === STREAM_OFFLINE) {
        this.log.info('Стрим закончился');
        return this.#setLive(false);
      }
      if (event.reward?.id !== this.status.reward?.id) return;
      if (type === REDEMPTION_ADD) this.requests.handle(event);
      // Модератор вернул баллы или отметил заказ в очереди наград Twitch — убираем трек
      if (type === REDEMPTION_UPDATE && event.status !== 'UNFULFILLED') this.queue.removeByRedemption(event.id);
    });
  }

  async #subscribe(sessionId) {
    const condition = { broadcaster_user_id: this.id };
    await this.api.subscribe(REDEMPTION_ADD, condition, sessionId);
    await this.api.subscribe(REDEMPTION_UPDATE, condition, sessionId);
    // Начало стрима — новая сессия для счётчика Valorant (разрешений не требует)
    await this.api.subscribe(STREAM_ONLINE, condition, sessionId);
    await this.api.subscribe(STREAM_OFFLINE, condition, sessionId);
  }

  // Twitch разрешает менять статус заказов только у наград, созданных этим же приложением,
  // поэтому награду создаём сами, а не используем сделанную вручную
  async #ensureReward() {
    const rewards = await this.api.getOwnRewards();
    const { rewardTitle } = this.settings;
    let reward = rewards.find((r) => r.id === this.profile.rewardId) ?? rewards.find((r) => r.title === rewardTitle);
    if (!reward) {
      reward = await this.api.createReward({
        title: rewardTitle,
        cost: this.settings.rewardCost,
        prompt: this.settings.rewardPrompt,
        is_user_input_required: true,
        should_redemptions_skip_request_queue: false,
      });
      this.log.info(`Создана награда «${reward.title}» за ${reward.cost} баллов`);
    } else if (reward.should_redemptions_skip_request_queue || !reward.is_user_input_required || !reward.is_enabled ||
      reward.prompt !== this.settings.rewardPrompt) {
      reward = await this.api.updateReward(reward.id, {
        is_enabled: true,
        is_user_input_required: true,
        should_redemptions_skip_request_queue: false,
        prompt: this.settings.rewardPrompt,
      });
    }
    this.profile.rewardId = reward.id;
    this.#saveProfile();
    this.#setStatus({ reward: pickReward(reward) });
  }

  // EventSub не присылает события, случившиеся пока соединения не было
  async #catchUp() {
    const pending = (await this.api.getUnfulfilledRedemptions(this.status.reward.id))
      .filter((r) => !this.queue.hasRedemption(r.id));
    if (!pending.length) return;
    this.log.info(`Найдено заказов, сделанных пока сервис был недоступен: ${pending.length}`);
    for (const r of pending) this.requests.handle(r);
  }

  start() {
    this.valorant.start();
    this.#starting ??=this.#run().finally(() => { this.#starting = null; });
    return this.#starting;
  }

  async #run() {
    if (!this.tokens) return;
    this.#setStatus({ error: null });
    try {
      await this.#ensureReward();
    } catch (err) {
      this.log.error(`Награда: ${this.#describe(err)}`);
      this.#setStatus({ error: this.#describe(err) });
      return;
    }
    this.eventsub.start();
    // Сервер мог запуститься посреди стрима — узнаём, идёт ли он. Без потери заказов: только статус
    this.api.isLive().then((live) => {
      clearTimeout(this.#offlineTimer);
      this.#setStatus({ live });
    }).catch((err) => this.log.warn(`Не удалось узнать, идёт ли стрим: ${err.message}`));
    try {
      await this.#catchUp();
    } catch (err) {
      this.log.warn(`Не удалось получить пропущенные заказы: ${err.message}`);
    }
  }

  async setRequestsOpen(open) {
    if (!this.status.reward) throw new Error('Награда ещё не создана — войдите через Twitch');
    const reward = await this.api.updateReward(this.status.reward.id, { is_paused: !open });
    this.#setStatus({ reward: pickReward(reward) });
    this.log.info(open ? 'Заказы открыты' : 'Заказы на паузе');
  }

  async applyRewardSettings() {
    if (!this.status.reward) return;
    try {
      const reward = await this.api.updateReward(this.status.reward.id, {
        title: this.settings.rewardTitle,
        cost: this.settings.rewardCost,
        prompt: this.settings.rewardPrompt,
      });
      this.#setStatus({ reward: pickReward(reward) });
    } catch (err) {
      throw new Error(`Twitch не принял настройки награды: ${this.#describe(err)}`);
    }
  }
}
