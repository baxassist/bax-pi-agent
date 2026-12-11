// Local opt-in reader for the project coordinator. No relay fallback: a reader never
// gains write access if the owner exits, rejects a worker, or runs a different version.
import {createConnection} from 'node:net';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {join, dirname, isAbsolute} from 'node:path';
import {access} from 'node:fs/promises';
import {endpoint, jsonWire, proof} from './owner-wire.js';

export class OwnerReader {
  #controller = new AbortController();
  #socket;
  #writer;
  online = false;
  constructor(directory, config, identity, entry, handlers) {
    Object.assign(this, {directory, config, identity, entry, handlers});
  }
  #status(state) {
    this.online = state === 'ready';
    this.handlers.status(state);
  }
  async start() {
    const signal = this.#controller.signal;
    try {
      if (!isAbsolute(this.entry) || typeof process.getuid !== 'function') throw Error('missing_owner');
      await access(join(dirname(this.entry), 'owner-process.js'));
      const path = await endpoint(this.directory, this.config);
      let attempts = 0;
      while (!signal.aborted) {
        const result = await this.#connect(path);
        if (signal.aborted) return;
        if (result === 'incompatible' || result === 'rejected') {
          this.#status(result);
          return;
        }
        this.#status('offline');
        if (result === 'missing' && attempts % 10 === 0) {
          const child = spawn(process.execPath, [join(dirname(this.entry), 'owner-process.js')], {
            cwd: this.directory,
            detached: true,
            stdio: ['pipe', 'ignore', 'ignore'],
            env: {PATH: process.env.PATH},
          });
          child.on('error', () => {});
          child.stdin.on('error', () => {});
          child.stdin.end(
            JSON.stringify({directory: this.directory, config: this.config, identity: this.identity})
          );
          child.unref();
        }
        attempts = result === 'lost' ? 0 : attempts + 1;
        await delay(Math.min(1000, 100 + attempts * 50), undefined, {signal});
      }
    } catch {
      if (!signal.aborted) this.#status('owner_unavailable');
    }
  }
  #connect(path) {
    if (this.#controller.signal.aborted) return Promise.resolve('lost');
    return new Promise((resolve) => {
      const socket = (this.#socket = createConnection(path));
      let outcome = 'rejected',
        attached = false,
        earlyStatus;
      const timer = setTimeout(() => socket.destroy(), 5000);
      socket.on('error', (e) => {
        if (['ENOENT', 'ECONNREFUSED'].includes(e.code)) outcome = 'missing';
      });
      socket.once('close', () => {
        clearTimeout(timer);
        this.#writer = undefined;
        this.#socket = undefined;
        resolve(outcome);
      });
      const send = jsonWire(socket, (msg) => {
        if (this.#controller.signal.aborted) return;
        if (msg.event === 'challenge' && !attached) {
          if (msg.protocol !== 2 || msg.mode !== 'history' || msg.version !== this.identity.agent_version) {
            outcome = 'incompatible';
            socket.destroy();
            return;
          }
          send({
            op: 'attach',
            mode: 'history',
            session: this.identity.session_id,
            title: this.handlers.title(),
            state: this.handlers.state(),
            proof: proof(this.config.secret, msg.nonce, this.identity.session_id, 'history'),
          });
        } else if (msg.event === 'attached' && msg.session === this.identity.session_id) {
          attached = true;
          clearTimeout(timer);
          outcome = 'lost';
          this.#writer = send;
          if (earlyStatus) this.#status(earlyStatus);
        } else if (msg.event === 'status') {
          if (attached) this.#status(msg.state);
          else earlyStatus = msg.state;
        } else if (attached && msg.event === 'frame') {
          const f = msg.frame;
          if (f.session !== this.identity.session_id || !['history', 'subscribe'].includes(f.type))
            throw Error();
          for (const row of this.handlers.read(f))
            if (!send({op: 'reply', request: msg.id, type: 'message', fields: {...row, history_rid: f.rid}}))
              return;
          send({
            op: 'reply',
            request: msg.id,
            type: 'history.done',
            last: true,
            fields: {history_rid: f.rid},
          });
        }
      });
    });
  }
  live(type, fields) {
    return (this.online || type === 'status') && this.#writer?.({op: 'live', id: randomUUID(), type, fields});
  }
  stop() {
    this.online = false;
    this.#controller.abort();
    this.#socket?.destroy();
    this.#writer = undefined;
  }
}
