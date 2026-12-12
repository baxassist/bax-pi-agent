// Local POSIX worker transport. No TCP listener and no path or method dispatch from relay.
import {randomUUID, timingSafeEqual} from 'node:crypto';
import {lstat, chmod, unlink, rmdir} from 'node:fs/promises';
import {dirname} from 'node:path';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {endpoint, proof, jsonWire} from './owner-wire.js';
export {endpoint, proof, jsonWire};
import {ProjectOwner} from './project-owner.js';
import {OwnerRelay} from './owner-relay.js';
import {deliveredText, nextPrefix, taskContent} from './conversation.js';
import {uuid} from './registration.js';

// Called by the dedicated local process; do not bind until this process has won the OS lock.
export async function listenOwner(directory, config, identity, onIdle = () => {}) {
  const owner = new ProjectOwner(directory, config),
    bridge = new OwnerRelay(owner, config, identity);
  // Recreate the endpoint directory only after election: a previous owner may be exiting.
  let path;
  try {
    path = await endpoint(directory, config);
  } catch (e) {
    owner.close();
    throw e;
  }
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
      turn = null,
      readState = 'unknown';
    const workerState = (s) => (['ready', 'busy', 'waiting'].includes(s) ? s : 'unknown');
    const timeout = setTimeout(() => socket.destroy(), 5000);
    const send = jsonWire(socket, (msg) => {
      if (!handle) {
        if (
          msg.op !== 'attach' ||
          (msg.mode ?? 'queue') !== (identity.mode ?? 'queue') ||
          !uuid.test(msg.session) ||
          !/^[a-f0-9]{64}$/.test(msg.proof) ||
          !timingSafeEqual(
            Buffer.from(proof(config.secret, nonce, msg.session, msg.mode), 'hex'),
            Buffer.from(msg.proof, 'hex')
          )
        )
          throw Error();
        readState = workerState(msg.state);
        handle = bridge.attach(msg.session, {
          nativeNext: identity.mode !== 'history' && msg.native_next === true,
          nativeTurns: identity.mode !== 'history' && msg.native_turns === true,
          title: (typeof msg.title === 'string' && msg.title.trim().slice(0, 160)) || 'Разговор pi',
          state: () => (identity.mode === 'history' ? readState : turn ? 'busy' : 'ready'),
          status: (s) => send({event: 'status', state: s}),
          prepare: (f) => {
            if (
              msg.native_turns &&
              ['busy', 'waiting'].includes(readState) &&
              !turn &&
              !nextPrefix.test(f.text)
            )
              return null;
            try {
              taskContent({...f, text: deliveredText(f.text)});
            } catch {
              return null;
            }
            return {
              kind: turn && !nextPrefix.test(f.text) ? 'correction' : 'next',
              payload: {
                client: f.voice_job_id ? f.client_id : f.rid,
                text: f.text,
                attachments: f.attachments,
                voiceJob: f.voice_job_id ?? null,
              },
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
      if (identity.mode === 'history' && !['reply', 'live'].includes(msg.op)) throw Error();
      switch (msg.op) {
        case 'live':
          if (msg.type === 'status') readState = workerState(msg.fields?.state);
          result = handle.live(msg.type, msg.fields);
          break;
        case 'report':
          handle.report(msg.state);
          turn = msg.state.turn;
          result = true;
          break;
        case 'update':
          result = handle.update(msg.begin === true);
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
          result = msg.last && msg.complete ? true : slot.reply(msg.type, msg.fields);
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
    send({
      event: 'challenge',
      nonce,
      protocol: identity.mode === 'history' ? 2 : 3,
      version: identity.agent_version,
      mode: identity.mode ?? 'queue',
    });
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
      try {
        await Promise.all([...exits, stopped]);
        // rmdir only the empty private endpoint directory; never recursively clean a socket namespace.
        try {
          await rmdir(dirname(path));
        } catch (e) {
          if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(e.code)) throw e;
        }
      } finally {
        owner.close();
      }
    },
  };
}
