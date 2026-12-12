// One local owner of a single pi RPC child. Not an RPC gateway: accepts no
// prompt, tool, command line or address from the relay. Drop transcript output.
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {childArgs} from './managed-profile.js';
let child,
  timer,
  reap,
  released = false,
  ready = false,
  stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  clearTimeout(timer);
  if (!child) {
    process.exitCode = 1;
    process.disconnect?.();
    return;
  }
  child.stdin.end();
  child.kill('SIGTERM');
  reap = setTimeout(() => {
    if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
  }, 5000);
  reap.unref();
};
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
process.on('disconnect', () => {
  if (!released) stop();
});
process.on('message', (msg) => {
  if (msg === 'release' && ready && !stopping) {
    released = true;
    clearTimeout(timer);
    process.send?.('released', () => {
      if (process.connected) process.disconnect();
    });
  } else if (msg === 'stop') stop();
});
try {
  const chunks = [];
  let n = 0;
  for await (const buf of process.stdin) {
    if ((n += buf.length) > 65536) throw Error();
    chunks.push(buf);
  }
  if (stopping || !process.connected) throw Error();
  const {profile, session, nonce, path} = JSON.parse(Buffer.concat(chunks).toString());
  const args = childArgs(profile, session),
    id = randomUUID();
  if (path) {
    const i = args.indexOf('--session-id');
    args.splice(i, 2, '--session', path);
  }
  const env = {...process.env};
  for (const k of ['PI_SESSION_ID', 'PI_SESSION_FILE', 'PI_MODEL', 'PI_PROVIDER', 'PI_REASONING_LEVEL'])
    delete env[k];
  env.BAX_PI_MANAGED_NONCE = nonce;
  child = spawn(process.execPath, [profile.cli, ...args], {
    cwd: profile.cwd,
    env,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  child.stdin.on('error', () => {});
  child.on('error', stop);
  child.once('close', () => {
    clearTimeout(timer);
    clearTimeout(reap);
    if (process.connected) process.disconnect();
  });
  let line = '',
    oversized = false;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    const parts = chunk.split('\n');
    for (let i = 0; i < parts.length; i++) {
      if (!oversized) line += parts[i];
      if (line.length > 65536) {
        line = '';
        oversized = true;
      }
      if (i === parts.length - 1) break;
      try {
        if (!oversized && line) {
          const e = JSON.parse(line);
          if (e.type === 'response' && e.id === id) {
            if (
              e.success &&
              e.data?.sessionId === session &&
              (path ? e.data.sessionFile === path : e.data.messageCount === 0) &&
              e.data.pendingMessageCount === 0 &&
              !e.data.isStreaming &&
              !e.data.isCompacting
            ) {
              ready = true;
              process.send?.('ready');
            } else stop();
          } else if (
            e.type === 'extension_ui_request' &&
            ['input', 'editor', 'confirm', 'select'].includes(e.method) &&
            typeof e.id === 'string'
          ) {
            child.stdin.write(
              JSON.stringify({type: 'extension_ui_response', id: e.id, cancelled: true}) + '\n',
            );
          }
        }
      } catch {
        /* never echo RPC output */
      }
      line = '';
      oversized = false;
    }
  });
  timer = setTimeout(stop, 20000);
  child.stdin.write(JSON.stringify({type: 'get_state', id}) + '\n');
} catch {
  stop();
}
