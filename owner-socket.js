// Local POSIX worker transport. No TCP listener and no path or method dispatch from relay.
import {createHash, createHmac, randomUUID, timingSafeEqual} from 'node:crypto';
import {mkdir, lstat, chmod, realpath, unlink} from 'node:fs/promises';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {join} from 'node:path';
import {ProjectOwner} from './project-owner.js';
import {OwnerRelay} from './owner-relay.js';
import {taskContent} from './conversation.js';
import {uuid} from './registration.js';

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
export function proof(secret, nonce, session) {
  return createHmac('sha256', secret)
    .update(JSON.stringify(['bax.pi.worker.v1', nonce, session]))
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

// Called by the dedicated local process; do not bind until this process has won the OS lock.
export async function listenOwner(directory, config, identity, onIdle = () => {}) {
  const path = await endpoint(directory, config);
  const owner = new ProjectOwner(directory, config),
    bridge = new OwnerRelay(owner, config, identity);
  let started = false,
    closed = false,
    firstWorkerTimeout;
  const sockets = new Set();
  const server = createServer((socket) => {
    if (sockets.size >= 64) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    const nonce = randomUUID(),
      pending = new Map();
    let handle,
      turn = null;
    const timeout = setTimeout(() => socket.destroy(), 5000);
    const send = jsonWire(socket, (msg) => {
      if (!handle) {
        if (
          msg.op !== 'attach' ||
          !uuid.test(msg.session) ||
          !/^[a-f0-9]{64}$/.test(msg.proof) ||
          !timingSafeEqual(
            Buffer.from(proof(config.secret, nonce, msg.session), 'hex'),
            Buffer.from(msg.proof, 'hex')
          )
        )
          throw Error();
        handle = bridge.attach(msg.session, {
          title: 'Разговор pi',
          state: () => (turn ? 'busy' : 'ready'),
          status: (s) => send({event: 'status', state: s}),
          prepare: (f) => {
            try {
              taskContent(f);
            } catch {
              return null;
            }
            return {
              kind: turn && !/^\/bax-next(?:\s+|$)/.test(f.text) ? 'correction' : 'next',
              payload: {client: f.rid, text: f.text, attachments: f.attachments},
            };
          },
          wake: () => send({event: 'wake'}),
          frame: (frame, reply) => {
            if (pending.size >= 32) {
              reply('error', {
                operation: frame.type,
                rid: frame.rid,
                code: 'busy',
                delivery: 'rejected',
                message: 'Окно занято.',
              });
              return;
            }
            const id = randomUUID();
            pending.set(id, {reply, timer: setTimeout(() => pending.delete(id), 30000)});
            send({event: 'frame', id, frame});
          },
        });
        clearTimeout(firstWorkerTimeout);
        clearTimeout(timeout);
        send({event: 'attached', session: msg.session});
        if (!started) {
          started = true;
          bridge.start();
        }
        return;
      }
      let result;
      switch (msg.op) {
        case 'report':
          handle.report(msg.state);
          turn = msg.state.turn;
          result = true;
          break;
        case 'claim':
          result = handle.claim(msg.kind);
          break;
        case 'unconfirmed':
          result = handle.unconfirmed(msg.after);
          break;
        case 'settle':
          result = handle.settle(msg.receipt, msg.outcome);
          break;
        case 'reply': {
          const slot = pending.get(msg.request);
          if (!slot) {
            result = false;
            break;
          }
          if (msg.last) {
            clearTimeout(slot.timer);
            pending.delete(msg.request);
          }
          result = slot.reply(msg.type, msg.fields);
          break;
        }
        default:
          throw Error();
      }
      send({id: msg.id, result});
    });
    socket.once('close', () => {
      clearTimeout(timeout);
      for (const slot of pending.values()) clearTimeout(slot.timer);
      sockets.delete(socket);
      handle?.detach();
      if (!closed && sockets.size === 0) onIdle();
    });
    send({event: 'challenge', nonce});
  });
  try {
    // Only the elected owner may remove an abandoned endpoint; never remove a regular file.
    let stale;
    try {
      stale = await lstat(path);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    if (stale) {
      if (!stale.isSocket() || stale.uid !== process.getuid()) throw Error('Unexpected local endpoint');
      await unlink(path);
    }
    const listening = once(server, 'listening');
    server.listen(path);
    await listening;
    await chmod(path, 0o600);
  } catch (e) {
    if (server.listening) server.close();
    owner.close();
    throw e;
  }
  firstWorkerTimeout = setTimeout(onIdle, 15000);
  return {
    path,
    async close() {
      if (closed) return;
      closed = true;
      clearTimeout(firstWorkerTimeout);
      bridge.stop();
      const exits = [...sockets].map((sock) => new Promise((resolve) => sock.once('close', resolve)));
      const stopped = new Promise((resolve) => server.close(resolve));
      for (const sock of sockets) sock.destroy();
      await Promise.all([...exits, stopped]);
      owner.close();
    },
  };
}
