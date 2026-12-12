// Local grants and per-window tickets contain no provider or registration key.
// A ticket is bound to the exact source registration, real cwd, session, executor
// and local launch policy. It is not a credential and is not discoverable by attach.
import {createHmac, randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat, open, readFile, realpath, rename, unlink, writeFile} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {binding, bindingFile, uuid} from './registration.js';
import {localFlags, nativeCli, childArgs} from './managed-profile.js';
import {sdkExecutor} from './native-route.js';
const mac = (config, what, data) =>
  createHmac('sha256', config.secret)
    .update(
      JSON.stringify([
        'bax.windows.1',
        config.url,
        config.agent,
        config.key_id,
        config.install_id,
        what,
        data,
      ]),
    )
    .digest('hex');
async function privateText(file) {
  const h = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = await h.stat();
    if (!s.isFile() || s.nlink !== 1 || s.uid !== process.getuid() || s.mode & 0o077 || s.size > 65536)
      throw Error('Недоступная запись запуска.');
    return await h.readFile('utf8');
  } finally {
    await h.close();
  }
}
export async function windowProfile(pi, ctx, entry, root, gates, config) {
  const flags = localFlags(process.argv.slice(2)),
    extensions = flags.flatMap((f, i) => (['--extension', '-e'].includes(f) ? [flags[i + 1]] : []));
  // Without an authoritative runtime inventory, don't silently omit unknown hooks
  // or foreign extensions' session-scoped restrictions when launching another pi.
  const actual = await realpath(entry);
  if (process.execArgv.length || !flags.includes('--no-extensions') || extensions.length !== 1)
    throw Error('Для этого запуска нельзя подтвердить тот же набор расширений.');
  const named = await realpath(extensions[0]);
  if (named !== actual) {
    const manifest = JSON.parse(await readFile(join(named, 'package.json'), 'utf8'));
    if (
      manifest.name !== 'bax-pi-agent' ||
      JSON.stringify(manifest.pi?.extensions) !== '["./bax-extension.ts"]' ||
      (await realpath(join(named, 'bax-extension.ts'))) !== actual
    )
      throw Error('Доступно только явно загруженное расширение Бакса.');
  }
  const p = {
    node: process.execPath,
    cli: await nativeCli(process.argv[1]),
    flags,
    agentDir: await realpath(root),
    sessionDir: ctx.sessionManager.getSessionDir(),
    cwd: await realpath(ctx.cwd),
    model: ctx.model?.provider + '/' + ctx.model?.id,
    effort: pi.getThinkingLevel(),
    tools: pi.getActiveTools().slice().sort(),
    trusted: ctx.isProjectTrusted(),
    gates,
  };
  childArgs(p, ctx.sessionManager.getSessionId());
  p.executor = await sdkExecutor(config.secret, ctx, join(root, 'models.json'));
  if (!p.executor) throw Error('Исполнитель не подтверждён.');
  return p;
}
const grantPath = (dir, c) => join(dir, 'launch-' + mac(c, 'filename', 'project'));
export const fingerprint = (config, p) => mac(config, 'profile', p);
export async function permission(directory, config, profile, change) {
  const path = grantPath(directory, config);
  const stamp = change === 'disable' ? '' : fingerprint(config, profile);
  if (change === 'enable') {
    const tmp = path + '.' + randomUUID();
    await writeFile(tmp, stamp, {mode: 0o600, flag: 'wx'});
    await rename(tmp, path);
  }
  if (change === 'disable') {
    try {
      await unlink(path);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    return false;
  }
  try {
    return (await privateText(path)) === stamp;
  } catch (e) {
    if (e.code === 'ENOENT') return false;
    throw e;
  }
}
export async function issueTicket({root, cwd, source, session, config, profile, executor, feed}) {
  if (
    config.mode !== 'project' ||
    !uuid.test(source) ||
    !uuid.test(session) ||
    source === session ||
    !/^[a-f0-9]{64}$/.test(executor) ||
    typeof feed !== 'string' ||
    Buffer.byteLength(feed) > 8192
  )
    throw Error('Неверные параметры нового окна.');
  const file = await bindingFile(root, cwd, session),
    directory = dirname(file);
  if (!(await permission(directory, config, profile)) || (await binding(file)))
    throw Error('Нет локального разрешения на создание.');
  const data = {
    session,
    source,
    cwd: await realpath(cwd),
    profile: fingerprint(config, profile),
    executor,
    gates: profile.gates,
    feed,
  };
  const nonce = randomUUID();
  data.nonceHash = mac(config, 'launch-once', nonce);
  await writeFile(file + '.managed', JSON.stringify({data, sign: mac(config, 'ticket', data)}), {
    flag: 'wx',
    mode: 0o600,
  });
  return {
    nonce,
    activate: () => writeFile(file + '.activated', mac(config, 'activated', data), {flag: 'wx', mode: 0o600}),
  };
}
async function exactSessionFile(path, directory) {
  if (
    typeof path !== 'string' ||
    dirname(path) !== directory ||
    !path.endsWith('.jsonl') ||
    (await realpath(path)) !== path
  )
    throw Error('Файл разговора недоступен.');
  const s = await lstat(path);
  if (!s.isFile() || !s.size || s.nlink !== 1 || s.uid !== process.getuid() || s.mode & 0o022)
    throw Error('Файл разговора недоступен.');
}
async function record(path, value) {
  const tmp = path + '.' + randomUUID();
  await writeFile(tmp, JSON.stringify(value), {mode: 0o600, flag: 'wx'});
  await rename(tmp, path);
}
export async function recordResume(root, ctx, source, config, p, feed) {
  const session = ctx.sessionManager.getSessionId(),
    path = ctx.sessionManager.getSessionFile(),
    file = await bindingFile(root, ctx.cwd, session);
  await exactSessionFile(path, p.sessionDir);
  if (!(await permission(dirname(file), config, p))) throw Error();
  const data = {
    session,
    source,
    cwd: p.cwd,
    path,
    profile: fingerprint(config, p),
    executor: p.executor,
    gates: p.gates,
    feed,
  };
  await record(file + '.resume', {data, sign: mac(config, 'resume', data)});
  return data.profile;
}
export async function resumeTicket(root, cwd, session, config, p) {
  const file = await bindingFile(root, cwd, session),
    {data, sign} = JSON.parse(await privateText(file + '.resume'));
  if (
    data.session !== session ||
    data.cwd !== (await realpath(cwd)) ||
    sign !== mac(config, 'resume', data) ||
    data.profile !== fingerprint(config, p) ||
    !(await permission(dirname(file), config, p))
  )
    throw Error('Не подтверждены настройки исходного разговора.');
  await exactSessionFile(data.path, p.sessionDir);
  const nonce = randomUUID();
  await record(file + '.resuming', {proof: mac(config, 'resume-once', [nonce, sign])});
  return {nonce, path: data.path, activate: async () => {}};
}
export async function ticket(root, cwd, session, nonce) {
  const file = await bindingFile(root, cwd, session);
  if (nonce) {
    let raw;
    try {
      raw = await privateText(file + '.resume');
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    if (raw) {
      const {data, sign} = JSON.parse(raw);
      if (data.session !== session || !uuid.test(data.source) || data.cwd !== (await realpath(cwd)))
        throw Error();
      const config = await binding(await bindingFile(root, cwd, data.source));
      if (
        config?.mode !== 'project' ||
        sign !== mac(config, 'resume', data) ||
        JSON.parse(await privateText(file + '.resuming')).proof !== mac(config, 'resume-once', [nonce, sign])
      )
        throw Error();
      await unlink(file + '.resuming');
      return {data, config, resumed: true};
    }
  }
  let raw;
  try {
    raw = await privateText(file + '.managed');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  const {data, sign} = JSON.parse(raw);
  if (
    data.session !== session ||
    data.cwd !== (await realpath(cwd)) ||
    !uuid.test(data.source) ||
    data.source === session
  )
    throw Error('Привязка запуска недействительна.');
  // The issuer must be an explicitly bound source, not a chain of managed tickets.
  const config = await binding(await bindingFile(root, cwd, data.source));
  if (config?.mode !== 'project' || sign !== mac(config, 'ticket', data))
    throw Error('Исходная регистрация изменилась.');
  if (nonce) {
    if (mac(config, 'launch-once', nonce) !== data.nonceHash) throw Error('Запуск не подтверждён.');
    await writeFile(file + '.claimed', data.nonceHash, {flag: 'wx', mode: 0o600});
  } else if ((await privateText(file + '.activated')) !== mac(config, 'activated', data)) {
    throw Error('Создание этого окна не подтверждено.');
  }
  return {data, config};
}
