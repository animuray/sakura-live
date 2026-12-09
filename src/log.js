import { EventEmitter } from 'node:events';

// Журнал канала: последние события показываются в панели, все пишутся в консоль сервера
export class ChannelLog extends EventEmitter {
  entries = [];

  constructor(getName) {
    super();
    this.getName = getName;
  }

  #add(level, text) {
    const entry = { time: Date.now(), level, text };
    this.entries.push(entry);
    if (this.entries.length > 100) this.entries.shift();
    const stamp = new Date(entry.time).toISOString().slice(0, 19).replace('T', ' ');
    (level === 'error' ? console.error : console.log)(`[${stamp}] [${this.getName()}] ${text}`);
    this.emit('entry', entry);
  }

  info(text) { this.#add('info', text); }
  warn(text) { this.#add('warn', text); }
  error(text) { this.#add('error', text); }
}
