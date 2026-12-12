// Executed locally, from the known-good copy saved BEFORE installation. Never from a model tool.
// This restores Git source only; it does not edit pi settings, registration, session or delivery state.
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {dirname, join} from 'node:path';
import {readFile, open, unlink, rmdir, realpath} from 'node:fs/promises';
const exec = promisify(execFile);
async function restore() {
  const folder = dirname(fileURLToPath(import.meta.url)),
    gitDir = dirname(folder),
    root = dirname(gitDir);
  if (
    process.argv.length !== 3 ||
    process.argv[2] !== '--restore' ||
    folder !== join(root, '.git', 'bax-update-recovery') ||
    (await realpath(folder)) !== folder
  )
    throw Error('Запускайте сохранённую до обновления копию с --restore.');
  const git = async (...args) =>
    (
      await exec('git', ['-C', root, ...args], {
        env: {...process.env, GIT_TERMINAL_PROMPT: '0'},
        timeout: 15000,
      })
    ).stdout.trim();
  const lockPath = join(gitDir, 'bax-update.lock'),
    lock = await open(lockPath, 'wx', 0o600);
  try {
    const {before, target, branch} = JSON.parse(await readFile(join(folder, 'revisions.json'), 'utf8'));
    if (
      ![before, target].every((x) => typeof x === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(x)) ||
      before === target ||
      typeof branch !== 'string' ||
      (await git('rev-parse', '--absolute-git-dir')) !== gitDir ||
      (await git('rev-parse', 'HEAD')) !== target ||
      (await git('symbolic-ref', '-q', 'HEAD')) !== branch ||
      (await git('status', '--porcelain', '--untracked-files=all'))
    )
      throw Error('Исходные ревизии, ветка или чистота пакета не подтверждены.');
    await git('merge-base', '--is-ancestor', before, target);
    const upstream = await git('rev-parse', '--symbolic-full-name', '@{upstream}');
    if (!upstream.startsWith('refs/remotes/origin/')) throw Error('Нет проверенной ветки источника.');
    const restoredBranch = `bax-recovery/${target}`;
    // Preserve the installed branch and every ref (including the failed candidate).
    // No reset, force, dependency installation, network access or changes in another repo.
    await git(
      '-c',
      'core.hooksPath=/dev/null',
      'switch',
      '--no-overwrite-ignore',
      '-c',
      restoredBranch,
      before
    );
    await git('branch', '--set-upstream-to', upstream.slice('refs/remotes/'.length), restoredBranch);
    if ((await git('rev-parse', 'HEAD')) !== before) throw Error('Git не подтвердил восстановление.');
    console.log(
      `Восстановлена только копия пакета ${before}. Откройте прежний разговор, выполните /reload и /bax-status. Исходная ветка ${branch} сохранена.`
    );
    for (const f of ['revisions.json', 'recover.mjs']) await unlink(join(folder, f));
    await rmdir(folder);
  } finally {
    await lock.close();
    await unlink(lockPath);
  }
}
restore().catch(() => {
  console.error(
    'Не удалось подтвердить безопасное восстановление. Не сбрасывайте рабочую копию или очередь; проверьте состояние Git.'
  );
  process.exitCode = 1;
});
