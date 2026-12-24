import {randomUUID} from 'node:crypto';
import {uuid} from './registration.js';
import {nativePictures} from './pictures.js';
import {mkdir, mkdtemp, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

export const task = 'bax.pi.task';

// The intent and its receipts use the job UUID. Only the recording UUID
// links a voice preview to its native user message, including after reload.
function echoId(details) {
  if (typeof details?.rid !== 'string' || !uuid.test(details.rid)) return;
  if (!Object.hasOwn(details, 'voice_client')) return details.rid;
  const client = details.voice_client;
  if (typeof client === 'string' && uuid.test(client)) return client;
}

// A damaged intent cannot prove that replacing the native session is safe.
export function hasUnresolvedIntent(entries) {
  const pending = new Set();
  for (const entry of entries) {
    const intent = entry.type === 'custom' && entry.customType === 'bax.pi.intent';
    const rejected = entry.type === 'custom' && entry.customType === 'bax.pi.rejected';
    const echo = entry.type === 'custom_message' && entry.customType === task;
    if (!intent && !rejected && !echo) continue;
    const rid = (echo ? entry.details : entry.data)?.rid;
    if (typeof rid !== 'string' || !uuid.test(rid)) {
      if (intent) return true;
      continue;
    }
    if (intent) pending.add(rid);
    else pending.delete(rid);
  }
  return pending.size !== 0;
}
export const supports = [
  'subscribe',
  'history',
  'history.done',
  'run',
  'run.next',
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
// Neither tool arguments nor tool output are conversation text. Export only
// a known action, a source basename or a recognized command prefix.
const actions = new Map(Object.entries({
  read: 'Прочитан файл', edit: 'Изменён файл', write: 'Записан файл', grep: 'Поиск по коду', find: 'Поиск файлов',
  ls: 'Просмотр списка файлов', bash: 'Выполнена команда в терминале', bax_ask: 'Вопрос пользователю', bax_status: 'Проверка связи',
  bax_publish: 'Публикация в Поток', bax_resolve_question: 'Закрытие вопроса', bax_update: 'Обновление плагина',
}));
export function toolStep(id, tool, args) {
  if (typeof id !== 'string' || !id || !actions.has(tool)) return;
  const step = {id, tool};
  if (['read','edit','write','grep'].includes(tool) && typeof args?.path === 'string') {
    const name = args.path.split(/[\\/]/).at(-1);
    if (/^[A-Za-z0-9_][A-Za-z0-9_.+-]{0,70}\.(?:swift|py|js|ts|mjs|md|css|html|sh|rs|go)$/.test(name))
      step.file = name;
  }
  if (tool === 'bash' && typeof args?.command === 'string') {
    const cmd = /^(git (?:status|diff|log|fetch|push|commit|add)|npm (?:test|run build)|rg|ls|find|pytest|xcodebuild|scripts\/unittest\.sh)(?=\s|$)/.exec(args.command);
    if (cmd) step.command = cmd[1];
  }
  return step;
}
// Local display vocabulary only. Do not extend the session.view wire allowlist
// or copy arbitrary executable names, shell fragments or arguments into history.
const activities = [
  [/^(?:python3? -m (?:pytest|unittest)|pytest)$/, 'Запуск тестов Python'],
  [/^python3? -m (?:py_compile|compileall)$/, 'Проверка синтаксиса Python'],
  [/^python3?$/, 'Запуск Python'],
  [/^node --test$/, 'Запуск тестов Node.js'], [/^node --check$/, 'Проверка синтаксиса JavaScript'],
  [/^node$/, 'Запуск Node.js'], [/^(?:npm|pnpm|yarn) (?:run )?build$/, 'Сборка проекта'],
  [/^(?:(?:npm|pnpm|yarn) (?:run )?test|scripts\/unittest\.sh|swift test|cargo test|go test)$/, 'Запуск тестов'],
  [/^(?:tsc|npx tsc)$/, 'Запуск компилятора TypeScript'], [/^xcodebuild$/, 'Запуск Xcode Build'],
  [/^git status$/, 'Проверка состояния Git'], [/^git diff$/, 'Просмотр изменений в Git'],
  [/^git log$/, 'Просмотр истории Git'], [/^git fetch$/, 'Получение изменений из Git'],
  [/^git add$/, 'Подготовка файлов к коммиту'], [/^git commit$/, 'Создание коммита'],
  [/^git push$/, 'Отправка изменений в Git'], [/^(?:rg|grep)$/, 'Поиск по коду'],
  [/^ls$/, 'Просмотр списка файлов'], [/^find$/, 'Поиск файлов'], [/^pwd$/, 'Проверка текущей папки'],
];
function activity(command) {
  if (typeof command !== 'string') return;
  // Only a literal directory prefix, not shell expansion, quoting or later pipeline stages.
  const first = command.trimStart().split(/[\r\n]/, 1)[0]
    .replace(/^cd[ \t]+[\w./+-]+[ \t]*&&[ \t]*/, '')
    .replace(/^git[ \t]+-C[ \t]+[\w./+-]+[ \t]+/, 'git ');
  const words = first.split(/[ \t]+/, 3);
  while (words.length) {
    const prefix = words.join(' ');
    const label = activities.find(([pattern]) => pattern.test(prefix));
    if (label) return label[1];
    words.pop();
  }
}
function stepText(step, failed) {
  const file = step.file ? ` ${step.file}` : '';
  if (step.tool === 'bash' && !step.activity)
    return failed ? 'Ошибка при выполнении команды в терминале' : actions.get(step.tool);
  const verb = {read:'прочитать', edit:'изменить', write:'записать'}[step.tool];
  if (failed && verb) return `Не удалось ${verb} файл${file}`;
  const label = step.activity ?? actions.get(step.tool);
  return (failed ? `Ошибка: ${label[0].toLowerCase()}${label.slice(1)}` : label) +
    (step.tool === 'grep' && step.file ? ` · ${step.file}` : file);
}
export function assistantMetadata(entries) {
  const metadata = new Map(), calls = new Map();
  for (const entry of entries) {
    if (entry.type === 'message' && entry.message?.role === 'assistant' && Array.isArray(entry.message.content)) {
      for (const part of entry.message.content) {
        if (part.type !== 'toolCall' || typeof part.id !== 'string' || !part.id) continue;
        const step = calls.has(part.id) ? null : toolStep(part.id, part.name, part.arguments);
        if (step?.tool === 'bash') step.activity = activity(part.arguments?.command);
        calls.set(part.id, step);
      }
    }
    if (entry.type === 'custom' && entry.customType === 'bax.pi.assistant.meta' &&
        typeof entry.id === 'string' && entry.id && typeof entry.data?.message_id === 'string' &&
        entry.data.message_id) metadata.set(entry.id, entry.data);
  }
  return {metadata, calls};
}
// A closed question alone is not proof: it may have been dismissed manually.
// First bind the exact question and native entry by ID on the selected branch.
// Only then check that the immutable choice matches the already delivered body.
export function deliveredChoice(entries, id, option) {
  const cards = [], parts = [], messages = [];
  for (const e of entries) {
    if (e.type === 'custom_message' && e.customType === task && e.details?.answer === id) messages.push(e);
    if (e.type !== 'custom') continue;
    if (e.customType === 'bax.pi.question' && e.data?.question_id === id) cards.push(e.data);
    if (e.customType === 'bax.pi.group' && Array.isArray(e.data))
      cards.push(...e.data.filter(q => q?.question_id === id));
    if (e.customType === 'bax.pi.group.answer' && e.data?.id) parts.push(e.data);
  }
  if (cards.length !== 1) return false;
  const q = cards[0], content = `${q.text}\nОтвет: ${option}`;
  const own = parts.filter(p => p.id === id);
  if (own.length) return !!q.group_id && own.length === 1 && own[0].group === q.group_id &&
    own[0].content === content && !messages.length;
  if (messages.length !== 1) return false;
  if (!q.group_id) return messages[0].content === content;
  const previous = parts.filter(p => p.group === q.group_id);
  const body = [...previous, {index: q.index, content}].sort((a, b) => a.index - b.index).map(p => p.content).join('\n\n');
  return messages[0].content === body;
}

export function message(entry, index, session, {metadata, calls} = {}) {
  const entryID = typeof entry.id === 'string' && entry.id ? entry.id : randomUUID();
  if (
    entry.type === 'custom' &&
    entry.customType === 'bax.pi.update.notice' &&
    typeof entry.data === 'string'
  )
    return {
      id: index + 1,
      message_id: `pi:${session}:${entryID}`,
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
        message_id: `pi:${session}:${entryID}`,
        kind: 'event',
        created_at: entry.timestamp,
        turn_id: entry.data.run,
        text,
      };
  }
  const remote = entry.type === 'custom_message' && entry.customType === task;
  const m = remote ? entry : entry.type === 'message' ? entry.message : null;
  if (m?.role === 'toolResult') {
    const step = calls?.get(m.toolCallId);
    if (!step || step.tool !== m.toolName || typeof m.isError !== 'boolean') return null;
    const text = stepText(step, m.isError);
    return {id:index+1, message_id:`pi:${session}:${entryID}`, kind:'tool', text, created_at:entry.timestamp};
  }
  if (!m || (!remote && !['assistant', 'user'].includes(m.role))) return null;
  const parts = Array.isArray(m.content) ? m.content : [];
  const text =
    typeof m.content === 'string'
      ? m.content
      : parts
          .filter((p) => p.type === 'text')
          .map((p) => p.text)
          .join('\n');
  const meta = m.role === 'assistant' ? metadata?.get(entry.parentId) : undefined;
  const images = meta?.images?.length ? meta.images : nativePictures(parts, entryID);
  const interrupted = m.role === 'assistant' && m.stopReason === 'aborted';
  if (!text && !images.length && !interrupted) return null;
  const kind = remote ? 'user' : m.role;
  const rid = remote && echoId(m.details);
  return {
    id: index + 1,
    message_id: meta?.message_id ?? `pi:${session}:${entryID}`,
    kind,
    created_at: Number.isFinite(m.timestamp) ? new Date(m.timestamp).toISOString() : entry.timestamp,
    text: text || (interrupted ? 'Ответ прерван.' : 'Изображение'),
    ...(images.length && {images}),
    ...(meta?.turn_id && {turn_id: meta.turn_id}),
    ...(rid && {rid}),
    ...(m.model && {model: m.model, effort: meta?.effort ?? m.thinkingLevel}),
  };
}
export function page(entries, before, limit, session) {
  const result = [],
    metadata = assistantMetadata(entries);
  // A long tool sequence folds into one disclosure, not a page of dialogue.
  // Keep the steps and their native cursors alongside the requested messages.
  let dialogue = 0;
  for (let i = Math.min(entries.length, (before || Infinity) - 1) - 1; i >= 0 && dialogue < limit; i--) {
    const row = message(entries[i], i, session, metadata);
    if (!row) continue;
    result.push(row);
    if (row.kind === 'user' || row.kind === 'assistant') dialogue++;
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
