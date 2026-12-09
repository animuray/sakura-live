import fs from 'node:fs';
import path from 'node:path';

export const DATA_DIR = path.resolve(import.meta.dirname, '..', 'data');

// name может содержать подпапки: 'channels/123/queue' → data/channels/123/queue.json
export function load(name, fallback) {
  try {
    return JSON.parse(fs.readFileSync(path.join(DATA_DIR, `${name}.json`), 'utf8')) ?? fallback;
  } catch {
    return fallback;
  }
}

// Запись через временный файл, чтобы не получить обрезанный JSON при падении
export function save(name, value) {
  const file = path.join(DATA_DIR, `${name}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2));
  fs.renameSync(`${file}.tmp`, file);
}

export function listDirs(name) {
  try {
    return fs.readdirSync(path.join(DATA_DIR, name), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
}
