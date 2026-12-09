import { EventEmitter } from 'node:events';

const EVENTSUB_URL = 'wss://eventsub.wss.twitch.tv/ws';

// Клиент EventSub по WebSocket: https://dev.twitch.tv/docs/eventsub/handling-websocket-events/
// onWelcome(sessionId) должен создать подписки — на это у нас 10 секунд после подключения.
export class EventSubClient extends EventEmitter {
  #ws = null;
  #onWelcome;
  #stopped = true;
  #retry = 0;
  #reconnectTimer = null;
  #watchdog = null;
  #keepaliveMs = 30_000;
  #seen = new Set();

  constructor(onWelcome) {
    super();
    this.#onWelcome = onWelcome;
  }

  start() {
    this.stop();
    this.#stopped = false;
    this.#connect(EVENTSUB_URL, true);
  }

  stop() {
    this.#stopped = true;
    clearTimeout(this.#reconnectTimer);
    clearTimeout(this.#watchdog);
    const ws = this.#ws;
    this.#ws = null;
    ws?.close();
    this.emit('status', 'stopped');
  }

  // fresh = новая сессия, нужны подписки; иначе это переезд по session_reconnect,
  // подписки переносятся сами, а старое соединение закрываем после welcome
  #connect(url, fresh) {
    const ws = new WebSocket(url);
    if (fresh) {
      this.#ws = ws;
      this.emit('status', 'connecting');
    }
    ws.onmessage = (event) => {
      this.#handle(ws, JSON.parse(event.data), fresh).catch((err) => this.#fail(ws, err));
    };
    ws.onclose = () => {
      if (ws !== this.#ws || this.#stopped) return;
      this.#ws = null;
      this.#scheduleReconnect();
    };
    ws.onerror = () => {}; // за ошибкой всегда следует close
  }

  async #handle(ws, msg, fresh) {
    this.#resetWatchdog();
    switch (msg.metadata.message_type) {
      case 'session_welcome': {
        const session = msg.payload.session;
        this.#keepaliveMs = (session.keepalive_timeout_seconds + 10) * 1000;
        if (this.#ws !== ws) {
          const old = this.#ws;
          this.#ws = ws;
          old?.close();
        }
        if (fresh) await this.#onWelcome(session.id);
        this.#retry = 0;
        this.emit('status', 'connected');
        break;
      }
      case 'session_reconnect':
        this.#connect(msg.payload.session.reconnect_url, false);
        break;
      case 'notification': {
        const id = msg.metadata.message_id;
        if (this.#seen.has(id)) break;
        this.#seen.add(id);
        if (this.#seen.size > 500) this.#seen.delete(this.#seen.values().next().value);
        this.emit('notification', msg.payload.subscription.type, msg.payload.event);
        break;
      }
      case 'revocation':
        this.emit('revoked', msg.payload.subscription);
        break;
    }
  }

  #fail(ws, err) {
    this.emit('error', err);
    if (ws !== this.#ws || this.#stopped) return;
    this.#ws = null;
    ws.close();
    this.#scheduleReconnect();
  }

  #resetWatchdog() {
    clearTimeout(this.#watchdog);
    this.#watchdog = setTimeout(() => {
      const ws = this.#ws;
      if (!ws || this.#stopped) return;
      this.#ws = null;
      ws.close();
      this.#scheduleReconnect();
    }, this.#keepaliveMs);
  }

  #scheduleReconnect() {
    if (this.#stopped) return;
    clearTimeout(this.#reconnectTimer);
    clearTimeout(this.#watchdog);
    const delay = Math.min(60_000, 1000 * 2 ** this.#retry++);
    this.emit('status', 'reconnecting');
    this.#reconnectTimer = setTimeout(() => this.#connect(EVENTSUB_URL, true), delay);
  }
}
