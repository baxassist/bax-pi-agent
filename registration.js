import {createHash, randomUUID} from 'node:crypto';
import {mkdir, readFile, readdir, realpath, rename, writeFile} from 'node:fs/promises';
import {dirname, join} from 'node:path';

export const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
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
    if (entry.isFile() && /^[a-f0-9]{64}\.json(?:\.history)?$/.test(entry.name)) {
      const v = await load(join(dir, entry.name));
      if (v && uuid.test(v.agent)) {
        const history = entry.name.endsWith('.history');
        byAgent.set(`${v.agent}:${history}`, history ? {...v, mode: 'history'} : v);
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
export async function save(root, file, config) {
  // Older extensions must not mistake a view-only grant for permission to execute tasks.
  const history = file + '.history';
  if (await load(config.mode === 'history' ? file : history))
    throw Error('Сначала отключите прежнюю привязку через /bax-disconnect.');
  if (config.mode === 'history') file = history;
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
  await rename(temp, file);
  return value;
}
