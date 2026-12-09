import { execFile } from 'node:child_process';
import { env } from './config.js';

export function runYtdlp(args, { timeout = 60_000 } = {}) {
  const base = [
    '--ignore-config', '--no-warnings', '--no-progress',
    ...(env.ytdlpCookies ? ['--cookies', env.ytdlpCookies] : []),
    ...env.ytdlpArgs,
  ];
  return new Promise((resolve, reject) => {
    execFile(env.ytdlpPath, [...base, ...args], { timeout, maxBuffer: 50 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (err) return reject(Object.assign(err, { stderr: String(stderr) }));
      resolve(stdout);
    });
  });
}

// Причина ошибки yt-dlp человеческими словами.
// serverIssue — проблема сервера, а не ролика: зрителю пишем общий текст, администратору — подробности.
export function describeError(err) {
  const text = err.stderr || err.message || '';
  if (err.code === 'ENOENT') {
    return { message: 'сервер не смог обработать ссылку', serverIssue: `yt-dlp не найден (${env.ytdlpPath}) — установите его, см. README` };
  }
  if (err.killed) return { message: 'YouTube слишком долго отвечает, попробуй позже', serverIssue: 'yt-dlp не уложился в отведённое время' };
  if (/not a bot|Sign in to confirm you/i.test(text)) {
    return {
      message: 'YouTube временно не отдаёт видео, попробуй позже',
      serverIssue: 'YouTube требует подтвердить, что сервер не бот. Настройте YTDLP_COOKIES (см. README)',
    };
  }
  if (/confirm your age|age.restricted|inappropriate for some users/i.test(text)) return { message: 'у ролика ограничение по возрасту' };
  if (/Private video/i.test(text)) return { message: 'видео скрыто автором' };
  if (/members.only|Join this channel/i.test(text)) return { message: 'видео только для спонсоров канала' };
  if (/in your country|geo.?restrict/i.test(text)) return { message: 'видео недоступно в стране сервера' };
  if (/unavailable|not available|removed|does not exist|Incomplete YouTube ID/i.test(text)) return { message: 'видео недоступно' };
  const line = text.split('\n').find((l) => l.startsWith('ERROR:')) || text.trim().split('\n').pop() || err.message;
  return { message: 'не получилось загрузить видео', serverIssue: `yt-dlp: ${line.slice(0, 300)}` };
}
