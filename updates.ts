import {execFile, spawn} from 'node:child_process';
import {mkdir, mkdtemp, open, readFile, realpath, rm, rmdir, unlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {createInterface} from 'node:readline';
import {once} from 'node:events';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {
  DefaultPackageManager,
  getAgentDir,
  SettingsManager,
  type ExtensionAPI,
  type ExtensionContext,
} from '@earendil-works/pi-coding-agent';
import {Type} from 'typebox';

const exec = promisify(execFile);
const official =
  /^(?:git:)?(?:github\.com\/|https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)baxassist\/bax-pi-agent(?:\.git)?$/;
const checkpoint = 'bax.pi.update.checkpoint';
export const updateNotice = 'bax.pi.update.notice';
type Binding = {agent: string; install_id: string};
type Receipt = Binding & {session: string; target: string; commit?: string};
class UpdateError extends Error {}
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new UpdateError(message);
}
async function git(cwd: string, ...args: string[]) {
  const {stdout} = await exec('git', ['-C', cwd, ...args], {
    timeout: 30000,
    maxBuffer: 512 * 1024, // Includes the shipped bundle for the isolated preflight.
    env: {...process.env, GIT_TERMINAL_PROMPT: '0'},
  });
  return stdout.trim();
}

// Probe the candidate BEFORE modifying the managed checkout. Never give the probe a
// real identity, registration, project, provider or inherited agent configuration.
async function probe(root: string, commit: string) {
  const pkg = JSON.parse(await git(root, 'show', `${commit}:package.json`));
  check(
    pkg.name === 'bax-pi-agent' &&
      /^\d+\.\d+\.\d+$/.test(pkg.version) &&
      JSON.stringify(pkg.pi?.extensions) === '["./bax-extension.ts"]',
    'Новая версия имеет неизвестный формат. Работающий пакет не изменён.'
  );
  const dir = await mkdtemp(join(tmpdir(), 'bax-pi-preflight-'));
  try {
    const entry = join(dir, 'bax-extension.ts');
    await writeFile(entry, await git(root, 'show', `${commit}:bax-extension.ts`), {mode: 0o600});
    const child = spawn(
      'pi',
      [
        '--agent-dir',
        join(dir, 'config'),
        '--mode',
        'rpc',
        '--offline',
        '--no-extensions',
        '--no-skills',
        '-e',
        entry,
      ],
      {cwd: dir, env: {PATH: process.env.PATH, HOME: dir, TERM: 'dumb'}, stdio: ['pipe', 'pipe', 'ignore']}
    );
    const done = once(child, 'close');
    const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
    let loaded = false;
    try {
      child.stdin.on('error', () => {});
      createInterface({input: child.stdout}).on('line', (line) => {
        try {
          const e = JSON.parse(line);
          if (
            e.type === 'extension_ui_request' &&
            e.method === 'notify' &&
            e.message?.startsWith(`Бакс ${pkg.version} · нет связи · `)
          )
            loaded = true;
          if (e.type === 'response' && e.id === 'commands') {
            if (e.success && e.data?.commands?.some((c: {name: string}) => c.name === 'bax-status'))
              child.stdin.write(JSON.stringify({type: 'prompt', id: 'probe', message: '/bax-status'}) + '\n');
            else child.kill();
          }
          if (e.type === 'response' && e.id === 'probe') child.kill();
        } catch {
          /* Invalid output cannot prove a successful load. */
        }
      });
      child.stdin.write(JSON.stringify({type: 'get_commands', id: 'commands'}) + '\n');
      await done;
    } finally {
      clearTimeout(timer);
    }
    check(loaded, 'Новая версия не загрузилась в проверочном pi. Прежняя версия осталась на месте.');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
  return pkg.version;
}

// No model-supplied path, source, ref, command or scope. Use the same resolver as pi.
async function install(pi: ExtensionAPI, ctx: ExtensionContext, loaded: string) {
  const meta = pi
    .getCommands()
    .find((command) => command.name === 'bax-update' && command.source === 'extension')?.sourceInfo;
  check(
    meta &&
      meta.origin === 'package' &&
      (meta.scope === 'user' || meta.scope === 'project') &&
      official.test(meta.source),
    'Нужна обычная установка официального Git-пакета без закреплённого ref. Временная или локальная копия не изменена.'
  );
  const agentDir = getAgentDir(),
    cwd = ctx.cwd;
  const manager = new DefaultPackageManager({
    cwd,
    agentDir,
    commandOutput: 'capture',
    settingsManager: SettingsManager.create(cwd, agentDir, {projectTrusted: meta.scope === 'project'}),
  });
  const packages = manager
    .listConfiguredPackages()
    .filter((p) => p.source.replace(/\.git$/, '').includes('baxassist/bax-pi-agent'));
  const pkg = packages[0];
  check(
    packages.length === 1 && pkg.source === meta.source && pkg.scope === meta.scope && pkg.installedPath,
    'Установка не найдена однозначно. Другие пакеты не обновлялись.'
  );
  const root = await realpath(pkg.installedPath);
  check(
    (await realpath(join(root, 'bax-extension.ts'))) === (await realpath(meta.path)) &&
      official.test(await git(root, 'config', '--get', 'remote.origin.url')),
    'Источник работающего расширения не совпадает с установленным пакетом.'
  );
  const lockPath = join(root, '.git', 'bax-update.lock');
  let lock;
  try {
    lock = await open(lockPath, 'wx', 0o600);
  } catch {
    throw new UpdateError('Пакет уже обновляется или недоступен для записи.');
  }
  try {
    check(!(await git(root, 'status', '--porcelain')), 'В установленной копии есть правки. Они не изменены.');
    const head = await git(root, 'rev-parse', 'HEAD');
    const latest = (await git(root, 'ls-remote', '--exit-code', 'origin', 'HEAD')).split(/\s/)[0];
    check(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(latest), 'Git не подтвердил доступную версию.');
    if (head !== latest) {
      const branch = await git(root, 'symbolic-ref', '-q', 'HEAD');
      check(
        branch !== `refs/heads/bax-recovery/${latest}`,
        'Эта ревизия уже не загрузилась в основном разговоре. Дождитесь следующей версии.'
      );
      await git(root, 'fetch', '--no-tags', 'origin', latest);
      try {
        await git(root, 'merge-base', '--is-ancestor', head, latest);
      } catch {
        throw new UpdateError('В установленной копии другая история Git. Локальные коммиты не изменены.');
      }
      const verified = await probe(root, latest);
      check(loaded !== verified, 'Ревизия изменилась без нового номера версии; прежний пакет не изменён.');
      check(
        (await git(root, 'rev-parse', 'HEAD')) === head && !(await git(root, 'status', '--porcelain')),
        'Установленная копия изменилась во время проверки. Обновление отменено.'
      );
      // Recovery must not depend on B loading. Save code from the clean working
      // A, not from the candidate. A concurrent or unfinished transition fails closed.
      const folder = join(root, '.git', 'bax-update-recovery');
      const self = JSON.parse(await git(root, 'show', head + ':package.json'));
      check(
        self.version === loaded,
        'Работающий плагин отличается от пакета на диске. Обновление не начато.'
      );
      const helper = await git(root, 'show', head + ':recover.mjs');
      try {
        await mkdir(folder, {mode: 0o700});
      } catch {
        throw new UpdateError(
          'Предыдущее обновление не подтверждено или каталог восстановления недоступен. Пакет не изменён.'
        );
      }
      await writeFile(join(folder, 'recover.mjs'), helper + '\n', {flag: 'wx', mode: 0o600});
      await writeFile(
        join(folder, 'revisions.json'),
        JSON.stringify({before: head, target: latest, branch}),
        {flag: 'wx', mode: 0o600}
      );
      ctx.ui.notify(
        `Если новая версия не загрузится в этом разговоре, сохранён инструмент возврата: ${join(folder, 'recover.mjs')}.`,
        'info'
      );
      try {
        await manager.update(meta.source);
      } finally {
        if ((await git(root, 'rev-parse', 'HEAD')) === head && !(await git(root, 'status', '--porcelain'))) {
          for (const f of ['revisions.json', 'recover.mjs']) await unlink(join(folder, f));
          await rmdir(folder);
        }
      }
    }
    check(
      (await git(root, 'rev-parse', 'HEAD')) === latest,
      'Пакет не обновлён до проверенной ревизии. Проверьте сеть и режим offline.'
    );
    const disk = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    check(
      disk.name === 'bax-pi-agent' && /^\d+\.\d+\.\d+$/.test(disk.version),
      'Не удалось проверить версию пакета на диске.'
    );
    return {version: disk.version as string, commit: latest};
  } finally {
    await lock.close();
    await unlink(lockPath);
  }
}

async function clearRecovery(pi: ExtensionAPI, commit: string) {
  const meta = pi.getCommands().find((c) => c.name === 'bax-update' && c.source === 'extension')?.sourceInfo;
  if (!meta || meta.origin !== 'package' || !official.test(meta.source)) return;
  const root = await realpath(join(meta.path, '..')),
    gitDir = join(root, '.git'),
    folder = join(gitDir, 'bax-update-recovery');
  const lock = await open(join(gitDir, 'bax-update.lock'), 'wx', 0o600);
  try {
    if ((await realpath(folder)) !== folder || (await git(root, 'rev-parse', 'HEAD')) !== commit) return;
    if (JSON.parse(await readFile(join(folder, 'revisions.json'), 'utf8')).target !== commit) return;
    for (const f of ['revisions.json', 'recover.mjs']) await unlink(join(folder, f));
    await rmdir(folder);
  } finally {
    await lock.close();
    await unlink(join(gitDir, 'bax-update.lock'));
  }
}

export function updates(
  pi: ExtensionAPI,
  loaded: string,
  options: {
    busy: () => boolean;
    binding: () => Binding | undefined;
    live: () => void;
    reserve?: () => Promise<false | (() => Promise<unknown>)>;
  }
) {
  let requested = false,
    running = false,
    scheduled = false,
    generation = 0;
  let target: {version: string; commit: string} | undefined, awaiting: Receipt | undefined;
  let requestOwner: string | undefined;
  const ownerKey = (ctx: ExtensionContext) => {
    const b = options.binding();
    return b ? `${ctx.sessionManager.getSessionId()}:${b.agent}:${b.install_id}` : undefined;
  };
  function notice(ctx: ExtensionContext, text: string) {
    pi.appendEntry(updateNotice, text);
    options.live();
    ctx.ui.notify(text, 'info');
  }
  function safe(ctx: ExtensionContext) {
    return ctx.isIdle() && !ctx.hasPendingMessages() && !options.busy();
  }
  function schedule(ctx: ExtensionContext) {
    if (!requested || running || scheduled || !safe(ctx)) return;
    scheduled = true;
    pi.sendUserMessage('/bax-update', {expandPromptTemplates: true});
  }
  pi.registerTool({
    name: 'bax_update',
    label: 'Обновить Бакс',
    description:
      'Только по явной просьбе пользователя обновить сам плагин Бакс. Устанавливает его из прежнего источника после завершения хода, не обновляет pi. Ожидание ещё не означает успех.',
    parameters: Type.Object({}),
    async execute(_id, _params, _signal, _onUpdate, ctx) {
      const owner = ownerKey(ctx);
      check(owner, 'Для проверяемого обновления сначала подключите этот разговор к Баксу.');
      if (!requested) requestOwner = owner;
      requested = true;
      return {
        content: [
          {
            type: 'text',
            text: 'Запрос принят. Обновление будет проверено в безопасной паузе; не объявляй его выполненным заранее.',
          },
        ],
        details: undefined,
      };
    },
  });
  pi.registerCommand('bax-update', {
    description: 'Проверить и применить обновление только Бакса',
    async handler(_, ctx) {
      scheduled = false;
      if (running) return;
      if (!requested) requestOwner = ownerKey(ctx);
      requested = true;
      if (!safe(ctx)) {
        ctx.ui.notify('Бакс дождётся завершения работы и ответа на открытые вопросы.', 'info');
        return;
      }
      const identity = options.binding();
      if (!identity || ownerKey(ctx) !== requestOwner) {
        requested = false;
        target = undefined;
        notice(ctx, 'Обновление не начато: нет подтверждённой связи с исходным агентом этого разговора.');
        return;
      }
      running = true;
      const owner = generation;
      let release: false | (() => Promise<unknown>) | undefined;
      try {
        release = await options.reserve?.();
        check(
          release !== false,
          'Обновление не начато: другое окно, активная задача или неподтверждённая доставка. Регистрация и пакет не изменены.'
        );
        if (generation !== owner || !safe(ctx)) return;
        const installed = target ?? (await install(pi, ctx, loaded));
        if (generation !== owner) return;
        target = installed;
        if (!safe(ctx)) return; // A new turn started while Git was working.
        const current = options.binding();
        check(
          current?.agent === identity.agent &&
            current.install_id === identity.install_id &&
            ownerKey(ctx) === requestOwner,
          'Связь изменилась. Применение не подтверждено.'
        );
        requested = false;
        if (target.version === loaded) {
          target = undefined;
          notice(ctx, `Бакс ${loaded} уже актуален и на связи.`);
          return;
        }
        const receipt: Receipt = {
          agent: identity.agent,
          install_id: identity.install_id,
          target: target.version,
          commit: target.commit,
          session: ctx.sessionManager.getSessionId(),
        };
        pi.appendEntry(checkpoint, receipt);
        ctx.ui.notify(`Бакс ${target.version} установлен. Ждём загрузки и подключения.`, 'info');
        await ctx.reload();
        return;
      } catch (error) {
        if (generation === owner) {
          requested = false;
          target = undefined;
          notice(
            ctx,
            error instanceof UpdateError
              ? error.message
              : 'Не удалось проверить или применить обновление Бакса. Проверьте доступ к источнику и /bax-status.'
          );
        }
      } finally {
        if (release) await release().catch(() => {});
        if (generation === owner) running = false;
      }
    },
  });
  pi.on('agent_settled', (_, ctx) => schedule(ctx));
  pi.on('session_shutdown', () => {
    generation++;
    requested = scheduled = running = false;
    target = awaiting = undefined;
  });
  return {
    schedule,
    restore(ctx: ExtensionContext) {
      const e = [...ctx.sessionManager.getBranch()]
        .reverse()
        .find((e) => e.type === 'custom' && e.customType === checkpoint);
      awaiting = e?.type === 'custom' ? (e.data as Receipt | undefined) : undefined;
    },
    ready(ctx: ExtensionContext) {
      if (!awaiting) return;
      const r = awaiting,
        binding = options.binding();
      awaiting = undefined;
      pi.appendEntry(checkpoint, null);
      if (
        binding?.agent === r.agent &&
        binding.install_id === r.install_id &&
        ctx.sessionManager.getSessionId() === r.session &&
        loaded === r.target
      ) {
        notice(ctx, `Бакс обновлён до ${loaded} и на связи. Разговор прежний: ${r.session}.`);
        if (r.commit) void clearRecovery(pi, r.commit).catch(() => {});
      } else notice(ctx, 'Новая версия или привязка отличается от ожидаемой. Обновление не подтверждено.');
    },
  };
}
