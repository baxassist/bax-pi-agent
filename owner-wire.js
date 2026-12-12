// Local POSIX worker transport. No TCP listener and no path or method dispatch from relay.
import {createHash, createHmac} from 'node:crypto';
import {mkdir, lstat, realpath} from 'node:fs/promises';
import {join} from 'node:path';

// Keep AF_UNIX paths below the Darwin sun_path limit even in a deeply nested project.
export async function endpoint(directory, config) {
  const scope = JSON.stringify([
    await realpath(directory),
    config.agent,
    config.key_id,
    config.install_id,
    config.url,
  ]);
  const dir = join(
    '/tmp',
    `bax-pi-${process.getuid()}-${createHash('sha256').update(scope).digest('hex').slice(0, 32)}`
  );
  await mkdir(dir, {recursive: true, mode: 0o700});
  const st = await lstat(dir);
  if (!st.isDirectory() || st.uid !== process.getuid() || (st.mode & 0o077) !== 0)
    throw Error('Unsafe local socket directory');
  return join(dir, 'owner.sock');
}
export function proof(secret, nonce, session, mode = 'queue') {
  return createHmac('sha256', secret)
    .update(
      JSON.stringify([mode === 'history' ? 'bax.pi.worker.v2' : 'bax.pi.worker.v3', mode, nonce, session])
    )
    .digest('hex');
}
export function jsonWire(socket, receive) {
  const limit = 16 * 1024 * 1024;
  let parts = [],
    size = 0;
  socket.on('error', () => socket.destroy());
  socket.on('data', (data) => {
    try {
      let i;
      while ((i = data.indexOf(10)) >= 0) {
        if (size + i > limit) throw Error();
        const part = data.subarray(0, i),
          line = size ? Buffer.concat([...parts, part], size + i) : part;
        parts = [];
        size = 0;
        data = data.subarray(i + 1);
        receive(JSON.parse(line.toString('utf8')));
      }
      if (size + data.length > limit || parts.length > 8192) throw Error();
      if (data.length) {
        parts.push(data);
        size += data.length;
      }
    } catch {
      socket.destroy();
    }
  });
  return (value) => {
    if (socket.destroyed || !socket.writable) return false;
    const line = JSON.stringify(value) + '\n';
    if (Buffer.byteLength(line) + socket.writableLength > limit) {
      socket.destroy();
      return false;
    }
    socket.write(line);
    return true;
  };
}
