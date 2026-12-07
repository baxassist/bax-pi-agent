import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const exec = promisify(execFile);
const git = async (cwd, args, maxBuffer) =>
  (await exec('git', args, {cwd, timeout: 5000, maxBuffer, encoding: 'buffer'})).stdout;
const blocked =
  /^(?:\.|sec$|не трогать$|credentials(?:\.json)?$|auth\.json$|id_(?:rsa|ed25519)$)|\.(?:pem|key|p12|pfx)$/i;
// Read indexed blobs by object ID: never follow a working tree symlink, run a
// textconv filter, or resolve a user-supplied path outside the index.
export async function files(cwd, path) {
  const index = (await git(cwd, ['ls-files', '--stage', '-z', '--', '.'], 8 << 20)).toString().split('\0');
  const entries = new Map();
  for (const row of index) {
    const m = /^(?:100644|100755) ([0-9a-f]{40,64}) 0\t([^\x00-\x1f]+)$/u.exec(row);
    if (m && !m[2].split('/').some((part) => blocked.test(part))) entries.set(m[2], m[1]);
  }
  if (path === undefined)
    return {paths: [...entries.keys()].slice(0, 5000), truncated: entries.size > 5000};
  const oid = entries.get(path);
  if (!oid) return {error: 'Файл не входит в доступные файлы Git.'};
  const size = Number((await git(cwd, ['cat-file', '-s', oid], 128)).toString());
  if (size > 256 * 1024) return {error: 'Файл больше 256 КиБ.'};
  const data = await git(cwd, ['cat-file', 'blob', oid], 256 * 1024);
  if (!data.includes(0))
    try {
      return {size, text: new TextDecoder('utf-8', {fatal: true}).decode(data), truncated: false};
    } catch {}
  return {error: 'Это не текст UTF-8.'};
}
