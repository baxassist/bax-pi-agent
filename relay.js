import {createHmac} from 'node:crypto';
import {hostname} from 'node:os';

const terminal = new Set([
  'unauthorized',
  'key_claimed',
  'wrong_engine',
  'unsupported_version',
  'agent_busy',
  'agent_taken',
]);
// No credential, transcript or arbitrary server error text is logged. A stale socket
// cannot dispatch after a reload or complete an operation on its replacement.
export class Relay {
  constructor(config, identity, handlers, Socket = WebSocket) {
    Object.assign(this, {config, identity, handlers, Socket});
  }
  start() {
    this.stop();
    this.attempt = 0;
    let busyRetries = 0;
    const connect = () => {
      let phase = 'hello',
        fatal = false,
        switching = false,
        last = Date.now();
      const ws = (this.ws = new this.Socket(this.config.url));
      const send = (type, fields = {}) => {
        if (this.ws !== ws || ws.readyState !== 1) return false;
        if (ws.bufferedAmount > 16 * 1024 * 1024) {
          ws.close();
          return false;
        }
        ws.send(JSON.stringify({v: 1, type, ...fields}));
        return true;
      };
      this.watch = setInterval(() => {
        if (Date.now() - last > (phase === 'ready' ? 65_000 : 12_000)) ws.close();
      }, 5000);
      ws.onopen = () =>
        send('hello', {
          engine: 'pi_agent',
          key_id: this.config.key_id,
          install_id: this.config.install_id,
          install_name: hostname(),
          ...this.identity,
        });
      ws.onerror = () => ws.close();
      ws.onmessage = ({data}) => {
        if (this.ws !== ws || phase === 'rejected') return;
        try {
          if (typeof data !== 'string' || Buffer.byteLength(data) > 16 * 1024 * 1024) throw Error();
          const f = JSON.parse(data);
          last = Date.now();
          if (f.v !== 1 || typeof f.type !== 'string') throw Error();
          if (
            f.type === 'error' &&
            terminal.has(f.code) &&
            (phase !== 'ready' || f.scope === 'connection')
          ) {
            // A new native session may authenticate before the old socket is released.
            // Retry the handshake only, never session.select or an unrelated window.
            switching = phase === 'auth' && f.code === 'agent_busy' && f.source === 'relay' &&
              f.scope === 'connection' && busyRetries < 3 && this.handlers.pendingSelection?.() === true;
            phase = 'rejected';
            fatal = !switching;
            if (fatal) this.handlers.status(f.code);
            ws.close();
            return;
          }
          if (
            phase === 'hello' &&
            f.type === 'challenge' &&
            typeof f.nonce === 'string' &&
            Number.isSafeInteger(f.ts)
          ) {
            const sign = createHmac('sha256', this.config.secret)
              .update(`${f.nonce}${f.ts}${this.config.key_id}`)
              .digest('hex');
            phase = 'auth';
            send('auth', {sign});
            return;
          }
          if (phase === 'auth' && f.type === 'ready' && f.agent === this.config.agent) {
            phase = 'ready';
            this.attempt = 0;
            this.send = send;
            this.handlers.status('ready');
            this.handlers.ready(send);
            return;
          }
          if (phase !== 'ready') throw Error();
          if (f.type === 'ping') {
            send('pong');
            return;
          }
          if (f.agent && f.agent !== this.config.agent) throw Error();
          const reply = (type, fields) =>
            send(type, {...(f.traceparent && {traceparent: f.traceparent}), ...fields});
          Promise.resolve(this.handlers.frame(f, reply)).catch(() =>
            reply('error', {
              rid: f.rid,
              session: f.session,
              operation: f.type,
              code: 'internal',
              delivery: 'unknown',
              message: 'Исход команды неизвестен. Проверьте сессию pi.',
            })
          );
        } catch {
          ws.close();
        }
      };
      ws.onclose = () => {
        if (this.ws !== ws) return;
        clearInterval(this.watch);
        this.send = undefined;
        this.ws = undefined;
        if (switching) {
          this.retry = setTimeout(connect, 1000 * 2 ** busyRetries++);
          this.handlers.status('connecting');
        } else if (!fatal) {
          this.handlers.status('offline');
          this.retry = setTimeout(connect, Math.min(60, 2 ** Math.min(this.attempt++, 6)) * 1000);
        }
      };
    };
    connect();
  }
  stop() {
    clearTimeout(this.retry);
    clearInterval(this.watch);
    const ws = this.ws;
    this.send = undefined;
    this.ws = undefined;
    ws?.close();
  }
}
