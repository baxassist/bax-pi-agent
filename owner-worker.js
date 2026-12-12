// Staged execution transport (not part of the public extension entry). Only a trusted
// local caller may report a verified executor. A lost socket invalidates all operations;
// do not silently reconnect a pending claim or turn a reader into a worker.
import {createConnection} from 'node:net';
import {randomUUID} from 'node:crypto';
import {endpoint, jsonWire, proof} from './owner-wire.js';

export async function connectWorker(directory, config, {session, version}, onWake, readHistory) {
  const path = await endpoint(directory, config);
  return new Promise((resolve, reject) => {
    const socket = createConnection(path),
      pending = new Map();
    let ready = false,
      challenged = false;
    const timer = setTimeout(() => socket.destroy(), 5000);
    function ask(op, fields) {
      if (!ready || socket.destroyed || pending.size >= 32)
        return Promise.reject(Error('Worker unavailable'));
      const id = randomUUID();
      return new Promise((ok, fail) => {
        const deadline = setTimeout(() => socket.destroy(), 15000);
        pending.set(id, {ok, fail, deadline});
        if (!send({id, op, ...fields})) socket.destroy();
      });
    }
    socket.once('close', () => {
      ready = false;
      clearTimeout(timer);
      reject(Error('Owner unavailable or incompatible'));
      for (const {fail, deadline} of pending.values()) {
        clearTimeout(deadline);
        fail(Error('Worker disconnected'));
      }
      pending.clear();
    });
    const send = jsonWire(socket, (msg) => {
      if (msg.event === 'challenge' && !challenged) {
        if (msg.mode !== 'queue' || msg.protocol !== 3 || msg.version !== version) throw Error();
        challenged = true;
        send({
          op: 'attach',
          mode: 'queue',
          session,
          title: `Разговор ${session.slice(0, 8)}`,
          native_next: true,
          proof: proof(config.secret, msg.nonce, session, 'queue'),
        });
      } else if (msg.event === 'attached' && challenged && !ready && msg.session === session) {
        ready = true;
        clearTimeout(timer);
        resolve({
          isCurrent: () => ready && !socket.destroyed,
          close: () => socket.destroy(),
          report: (state) => ask('report', {state}),
          claim: (kind) => ask('claim', {kind}),
          unconfirmed: (after) => ask('unconfirmed', {after}),
          settle: (receipt, outcome) => ask('settle', {receipt, outcome}),
        });
      } else if (ready && msg.event === 'frame') {
        const f = msg.frame;
        if (readHistory && f.session === session && ['subscribe', 'history'].includes(f.type)) {
          for (const row of readHistory(f))
            if (!send({op: 'reply', request: msg.id, type: 'message', fields: {...row, history_rid: f.rid}}))
              return;
          send({
            op: 'reply',
            request: msg.id,
            last: true,
            type: 'history.done',
            fields: {history_rid: f.rid},
          });
          return;
        }
        // The staged next-task worker is not a general RPC proxy.
        send({
          op: 'reply',
          request: msg.id,
          last: true,
          type: 'error',
          fields: {
            rid: msg.frame?.rid,
            operation: msg.frame?.type,
            code: 'unsupported',
            delivery: 'rejected',
            message: 'Эта команда недоступна исполнителю.',
          },
        });
      } else if (ready && msg.event === 'wake') onWake?.();
      else if (msg.id && pending.has(msg.id)) {
        const request = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(request.deadline);
        request.ok(msg.result);
      }
    });
  });
}
