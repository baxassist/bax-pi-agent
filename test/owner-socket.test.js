import test from 'node:test';
import manifest from '../package.json' with {type:'json'};
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createConnection} from 'node:net';
import {randomUUID, randomBytes, createHmac} from 'node:crypto';
import {once} from 'node:events';
import {lstat, mkdtemp, rm} from 'node:fs/promises';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {WebSocketServer} from 'ws';
import {endpoint, jsonWire, proof} from '../owner-socket.js';

// A real independent Node owner and real sockets; both worker reports and the relay
// are controlled. Nothing here proves that a production pi can identify a provider account.
test('private socket owner: restart before pull, reconnect B then A, single HMAC, no replay after lost receipt', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'bax-owned-ipc-')),
    server = new WebSocketServer({host: '127.0.0.1', port: 0});
  await once(server, 'listening');
  const config = {
    agent: randomUUID(),
    install_id: randomUUID(),
    key_id: randomUUID(),
    secret: randomBytes(32).toString('base64url'),
    url: `ws://127.0.0.1:${server.address().port}/agent`,
  };
  const path = await endpoint(directory, config),
    A = randomUUID(),
    B = randomUUID(),
    rid = randomUUID();
  const children = [],
    sockets = [],
    frames = [];
  let relay,
    connections = 0;
  async function wait(fn) {
    for (let i = 0; i < 300; i++) {
      const value = fn();
      if (value) return value;
      await delay(10);
    }
    assert.fail('expected event did not arrive');
  }
  const wire = (type, fields) => relay.send(JSON.stringify({v: 1, type, ...fields}));
  server.on('connection', (ws) => {
    relay = ws;
    connections++;
    ws.on('message', (raw) => {
      const f = JSON.parse(raw);
      frames.push(f);
      if (f.type === 'hello') wire('challenge', {nonce: 'test', ts: 42});
      if (f.type === 'auth') {
        assert.equal(
          f.sign,
          createHmac('sha256', config.secret)
            .update('test42' + config.key_id)
            .digest('hex')
        );
        wire('ready', {agent: config.agent});
      }
    });
  });
  async function launch() {
    const child = spawn(process.execPath, [fileURLToPath(new URL('../owner-process.js', import.meta.url))], {
      cwd: directory,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {PATH: process.env.PATH},
    });
    const exit = once(child, 'exit');
    const handle = {child, exit};
    children.push(handle);
    let output = '';
    child.stdout.on('data', (d) => (output += d));
    child.stdin.end(JSON.stringify({directory, config, identity: {path: directory, agent_version: 'test'}}));
    await wait(() => output.includes('"listening":true'));
    return handle;
  }
  async function worker(session, secret = config.secret) {
    const socket = createConnection(path),
      messages = [];
    sockets.push(socket);
    const closed = once(socket, 'close');
    const send = jsonWire(socket, (msg) => messages.push(msg));
    const challenge = await wait(() => messages.find((m) => m.event === 'challenge'));
    assert.equal(challenge.version,manifest.version,'owner reports its actual package, not the launcher version');
    send({op: 'attach', session, proof: proof(secret, challenge.nonce, session)});
    if (secret !== config.secret) {
      await closed;
      assert(!messages.some((m) => m.event === 'attached'));
      return;
    }
    await wait(() => messages.some((m) => m.event === 'attached'));
    return {
      socket,
      closed,
      messages,
      async ask(op, fields) {
        const id = randomUUID();
        send({id, op, ...fields});
        return (await wait(() => messages.find((m) => m.id === id))).result;
      },
    };
  }
  const state = {executor: 'trusted-test-binding', branch: 'root-test', turn: null};
  try {
    const first = await launch();
    const a = await worker(A);
    await a.ask('report', {state: {...state, turn: 'T'}});
    const b = await worker(B);
    await b.ask('report', {state});
    await worker(randomUUID(), 'wrong');
    await wait(() => frames.some((f) => f.type === 'session.changed' && f.session === A));
    assert.equal(connections, 1);
    wire('run', {rid, session: A, text: '/bax-next originally A'});
    await wait(() => a.messages.some((m) => m.event === 'wake'));
    first.child.kill('SIGKILL');
    await first.exit;
    await Promise.all([a.closed, b.closed]);
    const second = await launch();
    const b2 = await worker(B);
    await b2.ask('report', {state});
    assert.equal(await b2.ask('claim', {kind: 'next'}), null);
    const a2 = await worker(A);
    await a2.ask('report', {state});
    const receipt = await a2.ask('claim', {kind: 'next'});
    assert.equal(receipt.text, '/bax-next originally A');
    second.child.kill('SIGKILL');
    await second.exit;
    await Promise.all([a2.closed, b2.closed]);
    const third = await launch();
    const a3 = await worker(A);
    await a3.ask('report', {state});
    const b3 = await worker(B);
    await b3.ask('report', {state});
    await wait(() => frames.filter((f) => f.type === 'auth').length === 3);
    assert.equal(connections, 3);
    wire('run', {rid, session: A, text: '/bax-next originally A'});
    await wait(() => frames.some((f) => f.type === 'error' && f.delivery === 'unknown' && f.rid === rid));
    assert.equal(await a3.ask('claim', {kind: 'next'}), null);
    assert.deepEqual(await b3.ask('unconfirmed', {}), []);
    const [intent] = await a3.ask('unconfirmed', {});
    assert.equal(intent.client, rid);
    assert.equal(intent.digest, receipt.digest);
    assert.equal(Object.hasOwn(intent, 'text'), false);
    assert.equal(Object.hasOwn(intent, 'attachments'), false);
    assert.equal(Object.hasOwn(intent, 'dispatch'), false);
    assert.equal(await a3.ask('settle', {receipt: intent, outcome: 'accepted'}), false);
    assert.equal(
      await a3.ask('settle', {receipt: {...intent, proof: intent.verifier}, outcome: 'accepted'}),
      false
    );
    assert.deepEqual(await a3.ask('unconfirmed', {}), [intent]);
    wire('session.select', {session: B, expected_session: A, rid: 'pickB'});
    await wait(() => frames.some((f) => f.type === 'session.changed' && f.rid === 'pickB'));
    a3.socket.end();
    await a3.closed;
    const id = randomUUID();
    wire('run', {session: B, rid: id, text: 'only B'});
    await wait(() => b3.messages.some((m) => m.event === 'wake'));
    assert.equal((await b3.ask('claim', {kind: 'next'})).text, 'only B');
    assert.equal(connections, 3);
    b3.socket.end();
    await b3.closed;
    assert.deepEqual(await third.exit, [0, null]);
  } finally {
    for (const s of sockets) s.destroy();
    for (const {child, exit} of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exit;
    }
    for (const ws of server.clients) ws.terminate();
    await new Promise((r) => server.close(r));
    await rm(directory, {recursive: true, force: true});
    await assert.rejects(lstat(dirname(path)), {code: 'ENOENT'});
  }
});
