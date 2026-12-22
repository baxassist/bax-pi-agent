// Staged execution transport (not part of the public extension entry). Only a trusted
// local caller may report a verified executor. A lost socket invalidates all operations;
// do not silently reconnect a pending claim or turn a reader into a worker.
import {createConnection} from 'node:net';
import {randomUUID} from 'node:crypto';
import {workerMessage} from './conversation.js';
import {windowControls} from './project-commands.js';
import {endpoint, jsonWire, proof} from './owner-wire.js';

export async function connectWorker(
  directory,
  config,
  {session, version},
  onWake,
  readHistory,
  lifecycle = {}
) {
  const path = await endpoint(directory, config);
  return new Promise((resolve, reject) => {
    const socket = createConnection(path),
      pending = new Map();
    let ready = false,
      reason = 'rejected',
      earlyStatus,
      resolveClosed,
      challenged = false;
    const closed = new Promise((resolve) => {
      resolveClosed = resolve;
    });
    const stop = () => socket.destroy();
    lifecycle.signal?.addEventListener('abort', stop, {once: true});
    if (lifecycle.signal?.aborted) stop();
    socket.on('error', (e) => {
      if (['ENOENT', 'ECONNREFUSED'].includes(e.code)) reason = 'missing';
    });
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
      lifecycle.signal?.removeEventListener('abort', stop);
      resolveClosed();
      reject(Object.assign(Error('Owner unavailable or incompatible'), {code: reason}));
      for (const {fail, deadline} of pending.values()) {
        clearTimeout(deadline);
        fail(Error('Worker disconnected'));
      }
      pending.clear();
    });
    const send = jsonWire(socket, (msg) => {
      if (msg.event === 'challenge' && !challenged) {
        if (msg.mode !== 'queue' || msg.protocol !== 3 || msg.version !== version) {
          reason = 'incompatible';
          throw Error();
        }
        challenged = true;
        send({
          op: 'attach',
          mode: 'queue',
          session,
          title: lifecycle.title?.() || `Разговор ${session.slice(0, 8)}`,
          native_next: true,
          native_turns: lifecycle.fullWindow === true,
          proof: proof(config.secret, msg.nonce, session, 'queue'),
        });
      } else if (msg.event === 'attached' && challenged && !ready && msg.session === session) {
        ready = true;
        clearTimeout(timer);
        resolve({
          isCurrent: () => ready && !socket.destroyed,
          closed,
          close: stop,
          live: (type, fields) => ready && send({op: 'live', id: randomUUID(), type,
            fields: type === 'message' ? workerMessage(fields) : fields}),
          report: (state) => ask('report', {state}),
          update: (begin) => ask('update', {begin}),
          claim: (kind) => ask('claim', {kind}),
          unconfirmed: (after) => ask('unconfirmed', {after}),
          settle: (receipt, outcome) => ask('settle', {receipt, outcome}),
        });
        if (earlyStatus) lifecycle.status?.(earlyStatus);
      } else if (msg.event === 'status') {
        if (ready) lifecycle.status?.(msg.state);
        else earlyStatus = msg.state;
      } else if (ready && msg.event === 'frame') {
        const f = msg.frame;
        if (readHistory && f.session === session && ['subscribe', 'history'].includes(f.type)) {
          for (const row of readHistory(f))
            if (!send({op: 'reply', request: msg.id, type: 'message', fields: {...workerMessage(row), history_rid: f.rid}}))
              return;
          const state = f.type === 'subscribe' ? lifecycle.historyState?.() : undefined;
          if (state?.prefix && !send({op:'reply', request:msg.id, type:'delta', fields:{...state.prefix, history_rid:f.rid}})) return;
          send({
            op: 'reply',
            request: msg.id,
            last: true,
            type: 'history.done',
            fields: {history_rid: f.rid, view: state?.view},
          });
          lifecycle.afterHistory?.();
          return;
        }
        if (
          lifecycle.control &&
          f.session === session &&
          (f.type === 'voice.status' || ['managed.prepare','managed.release','managed.abort','managed.archived'].includes(f.type) || windowControls.includes(f.type))
        ) {
          let replied = false;
          const reply = (type, fields) => {
            replied = true;
            return send({op: 'reply', request: msg.id, last: true, type, fields});
          };
          Promise.resolve(lifecycle.control(f, reply)).then(
            () => {
              if (!replied) send({op: 'reply', request: msg.id, last: true, complete: true});
            },
            () =>
              reply('error', {
                rid: f.rid,
                operation: f.type,
                code: 'unavailable',
                message: 'Окно не подтвердило команду.',
              })
          );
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
