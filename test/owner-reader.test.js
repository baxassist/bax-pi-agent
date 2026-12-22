import test from 'node:test';
import manifest from '../package.json' with {type:'json'};
import assert from 'node:assert/strict';
import {randomUUID, randomBytes} from 'node:crypto';
import {mkdtemp, rm, stat} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {tmpdir} from 'node:os';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {WebSocketServer} from 'ws';
import {OwnerReader} from '../owner-reader.js';
import {endpoint} from '../owner-wire.js';
import {bindingFile, load, save, projectBindings} from '../registration.js';

// A reader's local grant, socket policy and remote command allowlist must agree.
test('history grant is invisible to old pi; two readers cannot write or leak background messages', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bax-owned-history-'));
  const server = new WebSocketServer({host: '127.0.0.1', port: 0});
  await once(server, 'listening');
  const A = randomUUID(),
    B = randomUUID(),
    file = await bindingFile(root, root, A),
    dir = dirname(file);
  const config = await save(root, file, {
    agent: randomUUID(),
    key_id: randomUUID(),
    secret: randomBytes(32).toString('base64url'),
    url: `ws://127.0.0.1:${server.address().port}/agent`,
    mode: 'history',
  });
  const path = await endpoint(dir, config),
    messages = [],
    workers = [],
    exits = [];
  let peer,
    auth = 0;
  async function wait(fn) {
    for (let i = 0; i < 200; i++) {
      const value = fn();
      if (value) return value;
      await delay(15);
    }
    assert.fail('expected history event did not arrive');
  }
  const send = (type, fields) => peer.send(JSON.stringify({v: 1, type, ...fields}));
  server.on('connection', (ws) => {
    peer = ws;
    ws.on('message', (raw) => {
      const f = JSON.parse(raw);
      messages.push(f);
      if (f.type === 'hello') send('challenge', {nonce: 'test', ts: 42});
      if (f.type === 'auth') {
        auth++;
        send('ready', {agent: config.agent});
      }
    });
  });
  const read = (id, session = id, version = manifest.version) => {
    const states = [];
    const worker = new OwnerReader(
      dir,
      config,
      {path: root, agent_version: version, mode: 'history', session_id: session},
      fileURLToPath(new URL('../bax-extension.ts', import.meta.url)),
      {
        title: () => id,
        state: () => (id === A ? 'busy' : 'ready'),
        status: (s) => states.push(s),
        read: (f) => [{kind: 'user', text: `${id} content`, id: 1}],
      }
    );
    workers.push(worker);
    exits.push(worker.start());
    return {worker, states};
  };
  try {
    assert.equal(await load(file), null);
    assert.equal((await projectBindings(file))[0].mode, 'history');
    assert.equal((await stat(file + '.history')).mode & 0o777, 0o600);
    await assert.rejects(save(root, file, {...config, mode: undefined}), /отключите/);
    const a = read(A);
    await wait(() => a.worker.online);
    const b = read(B);
    await wait(() => b.worker.online);
    const bad = read('bad', randomUUID(), 'different');
    await wait(() => bad.states.includes('incompatible'));
    assert(!bad.worker.online);
    const caps = await wait(() => messages.find((f) => f.type === 'caps'));
    assert.equal(caps.readonly, true);
    send('sessions.list', {archived: false});
    const listed = await wait(() => messages.find((f) => f.type === 'sessions'));
    assert.equal(listed.items.find((row) => row.session === A).state, 'busy');
    b.worker.live('status', {state: 'busy'});
    await wait(() => {
      const updated = messages.some(
        (f) => f.type === 'sessions' && f.items.some((row) => row.session === B && row.state === 'busy')
      );
      if (!updated) send('sessions.list', {archived: false});
      return updated;
    });
    for (const type of [
      'run',
      'cancel',
      'model.set',
      'answer',
      'files.read',
      'feed.publish',
      'power.set',
      'session.compact',
    ]) {
      const rid = randomUUID();
      send(type, {rid, session: A, text: 'must not execute'});
      assert.equal(
        (await wait(() => messages.find((f) => f.type === 'error' && f.rid === rid))).code,
        'read_only'
      );
    }
    const select = randomUUID();
    send('session.select', {session: B, expected_session: A, archived:false, rid: select});
    await wait(() => messages.some((f) => f.type === 'history.done' && f.history_rid === select));
    assert.deepEqual(
      messages
        .filter((f) => f.history_rid === select && f.type === 'message')
        .map((f) => [f.session, f.text]),
      [[B, `${B} content`]]
    );
    a.worker.live('message', {text: 'hidden A'});
    b.worker.live('message', {text: 'shown B'});
    await wait(() => messages.some((f) => f.text === 'shown B'));
    assert(!messages.some((f) => f.text === 'hidden A'));
    assert.equal(auth, 1);
  } finally {
    for (const reader of workers) reader.stop();
    await Promise.all(exits);
    for (const ws of server.clients) ws.terminate();
    await new Promise((r) => server.close(r));
    for (let i = 0; i < 200; i++) {
      try {
        await stat(dirname(path));
        await delay(10);
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
        break;
      }
    }
    await assert.rejects(stat(dirname(path)), {code: 'ENOENT'});
    await rm(root, {recursive: true, force: true});
  }
});
