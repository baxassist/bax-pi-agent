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
import {dispatchProof} from '../queue-payload.js';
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
    send({op: 'attach', session, native_turns: true, native_next: true, proof: proof(secret, challenge.nonce, session)});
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
    // A report prepared before asynchronous route verification can arrive after
    // a newer live projection. Owner revision numbers must not revive old rights.
    const latest = {epoch:randomUUID(), revision:4, state:'busy', turn_id:'T', actions:['run'], question:null, failures:[]};
    const stale = {...latest, revision:3, state:'waiting', actions:['run','answer'],
      question:{kind:'permission', question_id:randomUUID()}};
    await a.ask('live', {type:'session.view',fields:{view:latest}});
    await a.ask('report', {state:{...state, turn:'T', view:stale}});
    const task = {rid, session: A, text: 'originally A', intent: 'next', expected_turn: 'T'};
    for (const extra of [{expected_turn: 'T'}, {intent: 'next'}, {intent: 'next', expected_turn: 'other'},
      {intent: 'next', expected_turn: true}, {intent: 'invalid', expected_turn: 'T'}]) {
      const id = randomUUID();
      wire('run', {session: A, rid: id, text: task.text, ...extra});
      const answer = await wait(() => frames.find((f) => f.rid === id));
      assert.equal(answer.delivery, 'rejected');
    }
    wire('run', {session: A, rid: randomUUID(), text: '/bax-next literal'});
    await wait(() => a.messages.some((m) => m.event === 'wake'));
    const literal = await a.ask('claim', {kind: 'correction'});
    assert.equal(literal.text, '/bax-next literal');
    assert.equal(await a.ask('settle', {receipt: {...literal, proof: dispatchProof(literal)}, outcome: 'accepted'}), true);
    wire('run', task);
    await wait(() => frames.some((f) => f.rid === rid && f.type === 'run.queued'));
    assert.equal(await a.ask('claim', {kind: 'next'}), null);
    const snapshots = frames.filter(f => f.session === A && f.type === 'session.view');
    assert(snapshots.length > 0);
    assert(snapshots.every(f => f.view.question === null && !f.view.actions.includes('answer')));
    const job = randomUUID(), client_id = randomUUID(), generation = randomUUID();
    wire('run', {rid: job, voice_job_id:job, session:A, client_id, text:'voice'});
    await wait(() => frames.some(f => f.rid === job && f.type === 'voice.queued'));
    const voice = await a.ask('claim', {kind:'correction'});
    assert.equal(voice.client, client_id);
    wire('voice.status', {rid:generation, session:A, client_id, turn_id:''});
    const probe = await wait(() => frames.find(f => f.rid === generation));
    assert.equal(probe.type, 'voice.status');
    assert.equal(probe.status, 'queued');
    assert.equal(probe.turn_id, '');
    assert.equal(await a.ask('settle', {receipt:{...voice,turn_id:randomUUID(),proof:dispatchProof(voice)},outcome:'accepted'}), true);
    first.child.kill('SIGKILL');
    await first.exit;
    await Promise.all([a.closed, b.closed]);
    const second = await launch();
    const b2 = await worker(B);
    await b2.ask('report', {state});
    assert.equal(await b2.ask('claim', {kind: 'next'}), null);
    const a2 = await worker(A);
    await a2.ask('report', {state});
    for (const fields of [{}, {intent: 'next', expected_turn: 'other'}]) {
      const start = frames.length;
      wire('run', {rid, session: A, text: task.text, ...fields});
      await wait(() => frames.slice(start).some((f) => f.rid === rid && f.code === 'idempotency_conflict'));
    }
    const receipt = await a2.ask('claim', {kind: 'next'});
    assert.equal(receipt.text, task.text);
    assert.equal(receipt.afterTurn, 'T');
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
    wire('run', task);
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
    wire('session.select', {session: B, expected_session: A, archived:false, rid: 'pickB'});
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
    await assert.rejects(lstat(dirname(path)), {code: 'ENOENT'});
  } finally {
    for (const s of sockets) s.destroy();
    for (const {child, exit} of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exit;
    }
    for (const ws of server.clients) ws.terminate();
    await new Promise((r) => server.close(r));
    await rm(directory, {recursive: true, force: true});
  }
});
