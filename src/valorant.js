import { env } from './config.js';
import { load, save } from './store.js';

// Ранг Valorant для оверлея на стриме: текущий ранг и RR, плюс сколько RR и побед/поражений за стрим.
// Данные — неофициальный HenrikDev API (те же, что у Riot), бесплатный ключ даёт 30 запросов в минуту.

const POLL_MS = 60_000;
export const REGIONS = ['eu', 'na', 'ap', 'kr', 'latam', 'br'];

export function parseRiotId(text) {
  const value = String(text ?? '').trim();
  const at = value.lastIndexOf('#');
  if (at <= 0 || at === value.length - 1) return null;
  return { name: value.slice(0, at).trim(), tag: value.slice(at + 1).trim() };
}

class HenrikError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Эти ошибки не исправит запасной вариант запроса — сразу показываем их
const isFinal = (err) => [401, 403, 429].includes(err.status);

export class ValorantTracker {
  #timer = null;
  #polling = null;

  constructor(channel) {
    this.channel = channel;
    this.storeKey = `${channel.base}/valorant`;
    const saved = load(this.storeKey, {});
    this.config = { enabled: false, apiKey: '', name: '', tag: '', region: 'eu', ...saved.config };
    // session.matches: { id матча: изменение RR } — по id, чтобы ни один матч не посчитать дважды;
    // session.before — id матчей, сыгранных до начала сессии
    this.session = saved.session ?? null;
    this.current = saved.current ?? null;
    this.status = { ok: null, text: '' };
  }

  get riotId() {
    return this.config.name ? `${this.config.name}#${this.config.tag}` : '';
  }

  get ready() {
    return Boolean(this.config.enabled && this.config.apiKey && this.config.name && this.config.tag);
  }

  #save() {
    save(this.storeKey, { config: this.config, session: this.session, current: this.current });
  }

  #changed() {
    this.#save();
    this.channel.emit('change');
  }

  start() {
    this.stop();
    if (!this.ready) return;
    this.poll();
    this.#timer = setInterval(() => this.poll(), POLL_MS);
  }

  stop() {
    clearInterval(this.#timer);
    this.#timer = null;
  }

  updateConfig(patch) {
    if ('riotId' in patch) {
      const id = parseRiotId(patch.riotId);
      if (!id) throw new Error('Riot ID нужен в виде имя#тег, например addiction#0410');
      if (id.name !== this.config.name || id.tag !== this.config.tag) this.current = null;
      Object.assign(this.config, id);
    }
    if ('region' in patch) {
      if (!REGIONS.includes(patch.region)) throw new Error('Неизвестный регион');
      this.config.region = patch.region;
    }
    // Пустое поле ключа не стирает сохранённый: в панель ключ не возвращается
    if (typeof patch.apiKey === 'string' && patch.apiKey.trim()) this.config.apiKey = patch.apiKey.trim();
    if ('enabled' in patch) this.config.enabled = Boolean(patch.enabled);
    if (this.config.enabled && !this.session) this.session = { start: Date.now(), matches: {} };
    this.status = { ok: null, text: '' };
    this.#changed();
    this.start();
  }

  resetSession(reason) {
    this.session = { start: Date.now(), matches: {} };
    this.channel.log.info(reason ?? 'Valorant: начата новая сессия');
    this.#changed();
  }

  async #api(path) {
    let res;
    try {
      res = await fetch(env.henrikApiUrl + path, { headers: { Authorization: this.config.apiKey, Accept: 'application/json' } });
    } catch {
      throw new HenrikError(0, 'HenrikDev недоступен, повторю через минуту');
    }
    const body = await res.json().catch(() => ({}));
    if (res.ok) return body;
    const { name, tag, region } = this.config;
    const text = {
      401: 'HenrikDev не принял ключ — проверьте его',
      403: 'HenrikDev не принял ключ — проверьте его',
      404: `Игрок ${name}#${tag} не найден в регионе ${region}`,
      429: 'Слишком много запросов к HenrikDev, повторю через минуту',
    }[res.status] ?? `HenrikDev ответил ошибкой ${res.status}${body.errors?.[0]?.message ? `: ${body.errors[0].message}` : ''}`;
    throw new HenrikError(res.status, text);
  }

  #path() {
    const { name, tag, region } = this.config;
    return { r: region, n: encodeURIComponent(name), t: encodeURIComponent(tag) };
  }

  async #fetchRank() {
    const { r, n, t } = this.#path();
    try {
      const { data } = await this.#api(`/valorant/v3/mmr/${r}/pc/${n}/${t}`);
      return { rank: data?.current?.tier?.name ?? null, rr: data?.current?.rr ?? 0 };
    } catch (err) {
      if (isFinal(err)) throw err;
      const { data } = await this.#api(`/valorant/v2/mmr/${r}/${n}/${t}`);
      return { rank: data?.current_data?.currenttierpatched ?? null, rr: data?.current_data?.ranking_in_tier ?? 0 };
    }
  }

  async #fetchHistory() {
    const { r, n, t } = this.#path();
    try {
      const { data } = await this.#api(`/valorant/v2/mmr-history/${r}/pc/${n}/${t}`);
      return (data?.history ?? []).map((m) => ({ id: m.match_id, change: m.last_change ?? 0, date: Date.parse(m.date) }));
    } catch (err) {
      if (isFinal(err)) throw err;
      const { data } = await this.#api(`/valorant/v1/mmr-history/${r}/${n}/${t}`);
      return (data ?? []).map((m) => ({
        id: m.match_id,
        change: m.mmr_change_to_last_game ?? 0,
        date: m.date_raw ? m.date_raw * 1000 : Date.parse(m.date),
      }));
    }
  }

  poll() {
    this.#polling ??= this.#poll().finally(() => { this.#polling = null; });
    return this.#polling;
  }

  async #poll() {
    if (!this.config.apiKey || !this.config.name) {
      this.status = { ok: false, text: 'Укажите ключ HenrikDev и Riot ID' };
      return this.#changed();
    }
    try {
      const [rank, history] = await Promise.all([this.#fetchRank(), this.#fetchHistory()]);
      this.current = { ...rank, updatedAt: Date.now() };
      if (this.session) {
        // Матчи, сыгранные до начала сессии, запоминаем при первом опросе — на случай, если дата не распознается
        this.session.before ??= history.filter((m) => !(m.date >= this.session.start)).map((m) => m.id);
        const fresh = history.filter((m) => m.id && !this.session.before.includes(m.id) && !(m.id in this.session.matches));
        for (const m of fresh.reverse()) {
          this.session.matches[m.id] = m.change;
          this.channel.log.info(`Valorant: матч ${m.change > 0 ? '+' : ''}${m.change} RR, теперь ${rank.rank ?? 'без ранга'} ${rank.rr} RR`);
        }
      }
      this.status = { ok: true, text: `HenrikDev: ${this.riotId} найден, регион ${this.config.region}, ${rank.rank ?? 'без ранга'}` };
    } catch (err) {
      if (this.status.text !== err.message) this.channel.log.warn(`Valorant: ${err.message}`);
      this.status = { ok: false, text: err.message };
    }
    this.#changed();
  }

  #sessionStats() {
    const changes = Object.values(this.session?.matches ?? {});
    return {
      start: this.session?.start ?? null,
      rr: changes.reduce((sum, c) => sum + c, 0),
      wins: changes.filter((c) => c > 0).length,
      losses: changes.filter((c) => c < 0).length,
    };
  }

  // Для панели: ключ целиком не отдаём
  snapshot() {
    const { enabled, apiKey, region } = this.config;
    return {
      enabled,
      keySet: Boolean(apiKey),
      keyHint: apiKey ? `…${apiKey.slice(-4)}` : '',
      riotId: this.riotId,
      region,
      regions: REGIONS,
      status: this.status,
      current: this.current,
      session: this.#sessionStats(),
    };
  }

  // Для оверлея в OBS: только то, что показывается на стриме
  overlay() {
    if (!this.config.enabled || !this.current) return { visible: false };
    return { visible: true, rank: this.current.rank, rr: this.current.rr, session: this.#sessionStats() };
  }
}
