import { EventEmitter } from 'node:events';

export const events = new EventEmitter();
export const entries = [];

function add(level, text) {
  const entry = { time: Date.now(), level, text };
  entries.push(entry);
  if (entries.length > 100) entries.shift();
  const stamp = new Date(entry.time).toLocaleTimeString('ru-RU');
  (level === 'error' ? console.error : console.log)(`[${stamp}] ${text}`);
  events.emit('entry', entry);
}

export const info = (text) => add('info', text);
export const warn = (text) => add('warn', text);
export const error = (text) => add('error', text);
