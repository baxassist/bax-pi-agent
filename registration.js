import {linkSync, renameSync, unlinkSync} from 'node:fs';
import {createHash, randomUUID} from 'node:crypto';
import {mkdir, readFile, readdir, realpath, rename, writeFile} from 'node:fs/promises';
import {dirname, join} from 'node:path';

export const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
// Recognize the envelope before model input. A malformed or quoted credential must
// not fall through as a prompt. Only a standalone registration (optionally preceded
// by an explicit connection request) is eligible for the local confirmation dialog.
export function registrationPaste(text) {
  const id = uuid.source.slice(1, -1);
  const match = new RegExp(`${id}:${id}:`, 'i').exec(text);
  if (!match) return undefined;
  const prefix = text.slice(0, match.index).trim();
  if (prefix && !/^(?:подключи(?:ть)?(?:\s+к)?|connect(?:\s+to)?)\s+(?:бакс[ау]?|bax)(?:,?\s+(?:пожалуйста|пжлст|please))?\s*[:.!]?$/iu.test(prefix)) return null;
  try { return parseRegistration(text.slice(match.index)); } catch { return null; }
}
export function parseRegistration(input) {
  const [key, address, extra] = input.trim().split(/\s+/);
  const [agent, key_id, secret, rest] = key.split(':');
  if (
    extra ||
    rest !== undefined ||
    !uuid.test(agent) ||
    !uuid.test(key_id) ||
    !/^[\w-]{43}$/.test(secret ?? '')
  )
    throw Error('Нужны регистрация и адрес релея из Бакса.');
  let url;
  try {
    url = new URL(address);
  } catch {
    throw Error('Неверный адрес релея.');
  }
  if (
    !(
      url.protocol === 'wss:' ||
      (url.protocol === 'ws:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    ) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !url.pathname.endsWith('/agent')
  )
    throw Error('Нужен защищённый адрес wss://…/agent (ws только для localhost).');
  return {agent, key_id, secret, url: url.href};
}

// A binding is intentionally scoped to the exact cwd AND pi session, not the last opened terminal.
export async function bindingFile(root, cwd, session) {
  const digest = (value) => createHash('sha256').update(value).digest('hex');
  return join(root, 'bax-pi', digest(await realpath(cwd)), digest(session) + '.json');
}
// Discovery is limited to this exact project and only runs on local request.
export async function projectBindings(file) {
  const dir = dirname(file),
    byAgent = new Map();
  let entries;
  try {
    entries = await readdir(dir, {withFileTypes: true});
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  for (const entry of entries)
    if (entry.isFile() && /^[a-f0-9]{64}\.json(?:\.(?:history|project))?$/.test(entry.name)) {
      const v = await load(join(dir, entry.name));
      if (v && uuid.test(v.agent)) {
        const mode = entry.name.endsWith('.history')
          ? 'history'
          : entry.name.endsWith('.project')
            ? 'project'
            : undefined;
        byAgent.set(`${v.agent}:${mode ?? 'direct'}`, {...v, mode});
      }
    }
  return [...byAgent.values()];
}
export async function load(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw Error('Регистрация pi недоступна.');
  }
}
const suffix = (mode) => (mode === 'history' ? '.history' : mode === 'project' ? '.project' : '');
export async function binding(file) {
  const values = [];
  for (const mode of [undefined, 'history', 'project']) {
    const c = await load(file + suffix(mode));
    if (c) values.push({...c, mode});
  }
  if (values.length > 1) throw Error('Найдены разные режимы одного разговора. Подключение остановлено.');
  return values[0];
}
// Explicit idle migration: same registration, one atomic path change. A downgraded
// extension cannot interpret the separated queue binding as a direct execution grant.
export async function moveToProject(file, expected, canMove) {
  const current = await binding(file);
  if (
    !current ||
    current.mode ||
    !['agent', 'install_id', 'key_id', 'secret', 'url'].every((k) => current[k] === expected[k])
  )
    throw Error('Привязка изменилась. Переход отменён.');
  if (!canMove()) throw Error('Разговор или ход изменился. Переход отменён.');
  renameSync(file, file + '.project');
  return {...current, mode: 'project'};
}
export async function save(root, file, config, ifAbsent) {
  // Older extensions must not mistake a view-only grant for permission to execute tasks.
  const previous = await binding(file);
  if (previous && previous.mode !== config.mode)
    throw Error('Сначала отключите прежнюю привязку через /bax-disconnect.');
  file += suffix(config.mode);
  const dir = join(root, 'bax-pi');
  await mkdir(dir, {recursive: true, mode: 0o700});
  // One stable install identity for all sessions. The exclusive create is the claim.
  const installFile = join(dir, 'install-id');
  try {
    await writeFile(installFile, randomUUID(), {flag: 'wx', mode: 0o600});
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }
  const install_id = await readFile(installFile, 'utf8');
  if (!uuid.test(install_id)) throw Error('Не удалось прочитать ID установки.');
  const value = {...config, install_id};
  await mkdir(dirname(file), {recursive: true, mode: 0o700});
  const temp = file + '.' + randomUUID();
  await writeFile(temp, JSON.stringify(value), {flag: 'wx', mode: 0o600});
  if (ifAbsent) {
    try {
      if (await binding(file) || !ifAbsent()) throw Error('Привязка или разговор изменились.');
      linkSync(temp,file); // exclusive commit, never overwrite a competing direct grant
    } finally { unlinkSync(temp); }
  } else await rename(temp, file);
  return value;
}
