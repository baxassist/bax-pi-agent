import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const exec = promisify(execFile);
const git = async (cwd, args, maxBuffer) =>
  (await exec('git', args, {cwd, timeout: 5000, maxBuffer, encoding: 'buffer'})).stdout;
const blocked =
  /^(?:\.|sec$|не трогать$|credentials(?:\.json)?$|auth\.json$|id_(?:rsa|ed25519)$)|\.(?:pem|key|p12|pfx)$/i;
// Node does not expose openat(dir_fd). Use a fixed, isolated interpreter on hosts
// with POSIX descriptor-relative open. No fallback to a check-then-read path.
const workingReader = `import os,stat,sys
parts=sys.argv[1].split('/')
if not all(p and p not in ('.','..') for p in parts): sys.exit(1)
fd=os.open('.',os.O_DIRECTORY|os.O_RDONLY)
for p in parts[:-1]:
 n=os.open(p,os.O_DIRECTORY|os.O_NOFOLLOW|os.O_RDONLY,dir_fd=fd);os.close(fd);fd=n
n=os.open(parts[-1],os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=fd);os.close(fd)
s=os.fstat(n);limit=int(sys.argv[2])
if not stat.S_ISREG(s.st_mode) or s.st_nlink!=1 or s.st_size>limit: sys.exit(1)
with os.fdopen(n,'rb') as f: data=f.read(limit+1)
if len(data)>limit: sys.exit(1)
sys.stdout.buffer.write(data)`;
export const allowedPath = (path) =>
  typeof path === 'string' &&
  !/[\\\\\x00-\x1f]/.test(path) &&
  path.split('/').every((part) => part && !blocked.test(part.normalize('NFKC')));
export async function workingBytes(cwd, path, limit) {
  if (!allowedPath(path) || !['darwin', 'linux'].includes(process.platform)) throw Error('Unsupported path');
  return (
    await exec('/usr/bin/python3', ['-I', '-S', '-c', workingReader, path, String(limit)], {
      cwd,
      timeout: 5000,
      maxBuffer: limit,
      encoding: 'buffer',
      env: {PATH: '/usr/bin:/bin'},
    })
  ).stdout;
}
export async function files(cwd, path, source = 'working_tree') {
  const index = new TextDecoder('utf-8', {fatal: true})
    .decode(await git(cwd, ['ls-files', '--stage', '-z', '--', '.'], 8 << 20))
    .split('\0');
  const entries = new Map();
  for (const row of index) {
    const m = /^(?:100644|100755) ([0-9a-f]{40,64}) 0\t([^\x00-\x1f]+)$/u.exec(row);
    if (m && allowedPath(m[2])) entries.set(m[2], m[1]);
  }
  if (path === undefined) return {paths: [...entries.keys()].slice(0, 5000), truncated: entries.size > 5000};
  const oid = entries.get(path);
  if (!oid) return {error: 'Файл не входит в доступные файлы Git.'};
  let data;
  if (source === 'working_tree') {
    try {
      data = await workingBytes(cwd, path, 256 * 1024);
    } catch {
      return {
        source,
        error: 'Рабочий файл недоступен: нужен обычный файл до 256 КиБ без ссылок и POSIX Python 3.',
      };
    }
  } else if (source === 'index') {
    const size = Number((await git(cwd, ['cat-file', '-s', oid], 128)).toString());
    if (size > 256 * 1024) return {source, error: 'Файл больше 256 КиБ.'};
    data = await git(cwd, ['cat-file', 'blob', oid], 256 * 1024);
  } else return {error: 'Неизвестный источник файла.'};
  if (!data.includes(0))
    try {
      return {
        size: data.length,
        source,
        text: new TextDecoder('utf-8', {fatal: true}).decode(data),
        truncated: false,
      };
    } catch {}
  return {source, error: 'Это не текст UTF-8.'};
}
