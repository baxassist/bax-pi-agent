import {uuid} from './registration.js';
import {mkdir, mkdtemp, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

export const task = 'bax.pi.task';
export const supports = [
  'subscribe',
  'history',
  'history.done',
  'run',
  'answer',
  'cancel',
  'context.get',
  'session.compact',
  'model.get',
  'model.set',
  'files.list',
  'files.read',
  'attachments',
  'skills.list',
  'session.status.get',
];
export function message(entry, index, session) {
  if (entry.type === 'custom' && entry.customType === 'bax.pi.update.notice' && typeof entry.data === 'string')
    return {id:index+1, message_id:`pi:${session}:${entry.id}`, kind:'event', created_at:entry.timestamp, text:entry.data};
  const remote = entry.type === 'custom_message' && entry.customType === task;
  const m = remote ? entry : entry.type === 'message' ? entry.message : null;
  if (!m || (!remote && !['assistant', 'user'].includes(m.role))) return null;
  const parts = Array.isArray(m.content) ? m.content : [];
  const text =
    typeof m.content === 'string'
      ? m.content
      : parts
          .filter((p) => p.type === 'text')
          .map((p) => p.text)
          .join('\n');
  if (!text && !parts.some((p) => p.type === 'image')) return null;
  const kind = remote ? 'user' : m.role;
  return {
    id: index + 1,
    message_id: kind === 'assistant' ? `pi:${session}:a:${m.timestamp}` : `pi:${session}:${entry.id}`,
    kind,
    created_at: entry.timestamp,
    text: text || 'Изображение',
    ...(remote && {rid: m.details?.rid}),
    ...(m.model && {model: m.model, effort: m.thinkingLevel}),
  };
}
export function page(entries, before, limit, session) {
  const result = [];
  for (
    let i = Math.min(entries.length, (before || Infinity) - 1) - 1;
    i >= 0 && result.length < limit;
    i--
  ) {
    const row = message(entries[i], i, session);
    if (row) result.push(row);
  }
  return result.reverse();
}
export function taskContent(f) {
  if (!uuid.test(f.rid) || typeof f.text !== 'string' || f.text.length > 200000)
    throw Error('Нужны UUID запроса и текст.');
  const images = f.attachments ?? [];
  if (!Array.isArray(images) || images.length > 10) throw Error('Не более десяти файлов.');
  let size = 0;
  const parts = images.map((a) => {
    if (!a || typeof a.data !== 'string' || a.data.length > 8 * 1024 * 1024)
      throw Error('Некорректное изображение.');
    const data = Buffer.from(a.data, 'base64');
    size += data.length;
    if (size > 8 * 1024 * 1024 || data.toString('base64') !== a.data)
      throw Error('Некорректный размер или кодировка.');
    if (typeof a.mime === 'string' && !a.mime.startsWith('image/') && /^[\w.+-]+\/[\w.+-]+$/.test(a.mime)) {
      if (
        typeof a.name !== 'string' ||
        !a.name.trim() ||
        a.name.startsWith('.') ||
        /[\\/\x00-\x1f\x7f]/.test(a.name) ||
        Buffer.byteLength(a.name) > 240
      )
        throw Error('Недопустимое имя файла.');
      return {type: 'document', name: a.name, bytes: data};
    }
    const sig = data.subarray(0, 12).toString('hex');
    if (
      !{
        'image/png': /^89504e470d0a1a0a/,
        'image/jpeg': /^ffd8ff/,
        'image/webp': /^52494646........57454250/,
        'image/gif': /^47494638(?:3761|3961)/,
      }[a.mime]?.test(sig)
    )
      throw Error('Нужны изображения JPEG, PNG, GIF или WebP.');
    return {type: 'image', mimeType: a.mime, data: a.data};
  });
  if (!parts.length && !f.text.trim()) throw Error('Пустая задача.');
  return [{type: 'text', text: f.text}, ...parts];
}

// A fresh private directory for each document, outside the working tree. A name
// from the phone is one component, never an absolute path or a shell argument.
export async function materialize(parts, directory) {
  const content = [];
  for (const p of parts) {
    if (p.type !== 'document') {
      content.push(p);
      continue;
    }
    await mkdir(directory, {mode: 0o700, recursive: true});
    const target = join(await mkdtemp(join(directory, 'file-')), p.name);
    await writeFile(target, p.bytes, {mode: 0o600, flag: 'wx'});
    content.push({
      type: 'text',
      text: `Прикреплён файл ${JSON.stringify(p.name)}: ${JSON.stringify(target)}`,
    });
  }
  return content;
}
