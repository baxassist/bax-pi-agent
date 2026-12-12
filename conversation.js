import {uuid} from './registration.js';
import {nativePictures} from './pictures.js';
import {mkdir, mkdtemp, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

export const task = 'bax.pi.task';
export const nextPrefix = /^\/bax-next(?:\s+|$)/;
export const deliveredText = (text) => (typeof text === 'string' ? text.replace(nextPrefix, '') : text);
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
  'files.read.index',
  'attachments',
  'skills.list',
  'session.status.get',
];
export function legacyCollisions(entries) {
  const seen = new Set(),
    duplicates = new Set();
  for (const entry of entries)
    if (entry.type === 'message' && entry.message.role === 'assistant') {
      const ts = entry.message.timestamp;
      if (seen.has(ts)) duplicates.add(entry.id);
      else seen.add(ts);
    }
  return duplicates;
}
export function message(entry, index, session, previous, duplicates) {
  if (
    entry.type === 'custom' &&
    entry.customType === 'bax.pi.update.notice' &&
    typeof entry.data === 'string'
  )
    return {
      id: index + 1,
      message_id: `pi:${session}:${entry.id}`,
      kind: 'event',
      created_at: entry.timestamp,
      text: entry.data,
    };
  if (entry.type === 'custom' && entry.customType === 'bax.pi.cancel') {
    const text = {
      requested: 'Остановка запрошена. Результат ещё не подтверждён.',
      interrupted: 'pi подтвердил остановку хода.',
      completed: 'Ход успел завершиться до остановки.',
      failed: 'Ход завершился с ошибкой.',
    }[entry.data?.phase];
    if (text)
      return {
        id: index + 1,
        message_id: `pi:${session}:${entry.id}`,
        kind: 'event',
        created_at: entry.timestamp,
        turn_id: entry.data.run,
        text,
      };
  }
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
  const meta =
    previous?.customType === 'bax.pi.assistant.meta' &&
    previous.id === entry.parentId &&
    m.role === 'assistant' &&
    m.timestamp === previous.data?.timestamp
      ? previous.data
      : undefined;
  const images = meta?.images?.length ? meta.images : nativePictures(parts, entry.id);
  const interrupted = m.role === 'assistant' && m.stopReason === 'aborted';
  if (!text && !images.length && !interrupted) return null;
  const kind = remote ? 'user' : m.role;
  return {
    id: index + 1,
    message_id:
      meta?.message_id ??
      (kind === 'assistant' && !duplicates?.has(entry.id)
        ? `pi:${session}:a:${m.timestamp}`
        : `pi:${session}:${entry.id}`),
    kind,
    created_at: Number.isFinite(m.timestamp) ? new Date(m.timestamp).toISOString() : entry.timestamp,
    text: text || (interrupted ? 'Ответ прерван.' : 'Изображение'),
    ...(images.length && {images}),
    ...(meta?.turn_id && {turn_id: meta.turn_id}),
    // Relay treats a user message with rid as an acceptance. Native queue acceptance
    // is emitted only after disk readback, not when viewing the first in-memory turn.
    ...(remote && !m.details?.coordinator_receipt && {rid: m.details?.rid}),
    ...(m.model && {model: m.model, effort: meta?.effort ?? m.thinkingLevel}),
  };
}
export function page(entries, before, limit, session) {
  const result = [],
    duplicates = legacyCollisions(entries);
  for (let i = Math.min(entries.length, (before || Infinity) - 1) - 1; i >= 0 && result.length < limit; i--) {
    const row = message(entries[i], i, session, entries[i - 1], duplicates);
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
