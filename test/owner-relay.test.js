import test from 'node:test';
import {dispatchProof} from '../queue-payload.js';
import assert from 'node:assert/strict';
import {createHmac, randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {WebSocketServer} from 'ws';
import {ProjectOwner} from '../project-owner.js';
import {OwnerRelay} from '../owner-relay.js';

test('one HMAC relay for two workers: switch busy A to B, late frames do not leak, closing A keeps B connected', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bax-owned-relay-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const server = new WebSocketServer({host: '127.0.0.1', port: 0});
  await once(server, 'listening');
  t.after(
    () =>
      new Promise((resolve) => {
        for (const socket of server.clients) socket.terminate();
        server.close(resolve);
      })
  );
  const config = {
    agent: randomUUID(),
    install_id: randomUUID(),
    key_id: randomUUID(),
    secret: 'test-secret',
    url: `ws://127.0.0.1:${server.address().port}/agent`,
  };
  let socket,
    signed = 0;
  const frames = [];
  const send = (type, fields) => socket.send(JSON.stringify({v: 1, type, ...fields}));
  server.on('connection', (ws) => {
    socket = ws;
    ws.on('message', (raw) => {
      const f = JSON.parse(raw);
      frames.push(f);
      if (f.type === 'hello') send('challenge', {nonce: 'test', ts: 42});
      if (f.type === 'auth') {
        assert.equal(
          f.sign,
          createHmac('sha256', config.secret)
            .update('test42' + config.key_id)
            .digest('hex')
        );
        signed++;
        send('ready', {agent: config.agent});
      }
    });
  });
  async function wait(fn) {
    for (let i = 0; i < 200; i++) {
      const result = fn();
      if (result) return result;
      await delay(10);
    }
    assert.fail('expected coordinator event did not arrive');
  }
  const response = (type, rid) => wait(() => frames.find((f) => f.type === type && (!rid || rid === f.rid)));
  const owner = new ProjectOwner(dir, config);
  t.after(() => owner.close());
  const bridge = new OwnerRelay(owner, config, {path: dir, agent_version: 'test'});
  t.after(() => bridge.stop());
  let lateReply;
  const wakes = [];
  const worker = (id) => ({
    title: id,
    state: () => (id === 'A' ? 'busy' : 'ready'),
    status: () => {},
    prepare: (f) => ({kind: 'next', payload: {client: f.rid, text: f.text, attachments: f.attachments}}),
    wake: () => wakes.push(id),
    frame: (_f, r) => {
      lateReply = r;
    },
  });
  const a = bridge.attach('A', worker('A')),
    b = bridge.attach('B', worker('B'));
  const trust = {executor: 'fixture1', branch: 'fixture', turn: null};
  a.report({...trust, turn: 'run1'});
  b.report(trust);
  bridge.start();
  assert.equal((await response('session.changed')).session, 'A');
  for (const fields of [{}, {archived: null}, {archived: 0}, {archived: false, cursor: null}]) {
    const rid = randomUUID();
    send('sessions.list', {...fields, rid});
    assert.equal((await response('error', rid)).operation, 'sessions.list');
  }
  const listRid = randomUUID();
  send('sessions.list', {archived: false, rid: listRid});
  assert.equal((await response('sessions', listRid)).archived, false);
  assert.deepEqual(
    (await response('sessions')).items.map((i) => i.session),
    ['A', 'B']
  );
  send('run', {session: 'A', rid: 'taskA', text: 'only A'});
  assert.equal((await response('run.queued', 'taskA')).session, 'A');
  await wait(() => wakes.length === 1);
  send('subscribe', {session: 'A'});
  await wait(() => frames.filter((f) => f.type === 'run.queued' && f.rid === 'taskA').length === 2);
  assert(!frames.some((f) => f.type === 'run.received' && f.rid === 'taskA'));
  lateReply = undefined;
  send('history', {session: 'A', rid: 'readA'});
  await wait(() => lateReply);
  for (const archived of [undefined, null, 0, 'false']) {
    const rid = randomUUID();
    send('session.select', {session:'B', expected_session:'A', rid, archived});
    const error = await response('error', rid);
    assert.equal(error.operation, 'session.select');
    assert.equal(error.session, 'B');
    assert(!frames.some((f) => f.type === 'session.changed' && f.rid === rid));
  }
  send('session.select', {session: 'B', expected_session: 'A', archived:false, rid: 'selectB'});
  assert.equal((await response('session.changed', 'selectB')).session, 'B');
  assert.equal(lateReply('message', {text: 'late A'}), false);
  lateReply = undefined;
  send('subscribe', {session: 'B'});
  await wait(() => lateReply);
  assert(!frames.some((f) => f.type === 'run.queued' && f.session === 'B' && f.rid === 'taskA'));
  assert.equal(b.claim('next'), null);
  send('run', {session: 'A', rid: 'stale', text: 'do not retarget'});
  assert.equal((await response('error', 'stale')).code, 'stale_selection');
  a.report(trust);
  const ma = a.claim('next');
  assert.equal(ma.text, 'only A');
  assert.equal(a.settle({...ma, proof: dispatchProof(ma)}, 'accepted'), true);
  assert.equal((await response('run.received', 'taskA')).session, 'A');
  a.detach();
  send('run', {session: 'B', rid: 'taskB', text: 'only B'});
  await wait(() => wakes.length === 2);
  const mb = b.claim('next');
  assert.equal(mb.text, 'only B');
  send('run', {session: 'B', rid: 'taskB', text: 'only B'});
  assert.equal((await response('error', 'taskB')).delivery, 'unknown');
  assert.equal(b.settle({...mb, proof: dispatchProof(mb)}, 'accepted'), true);
  await response('run.received', 'taskB');
  send('run', {session: 'B', rid: 'taskB', text: 'only B'});
  await wait(() => frames.filter((f) => f.type === 'run.received' && f.rid === 'taskB').length === 2);
  assert.deepEqual(wakes, ['A', 'B']);
  assert.equal(b.claim('next'), null);
  assert.equal(signed, 1);
  assert.equal(frames.filter((f) => f.type === 'hello').length, 1);
  assert(!frames.some((f) => f.text === 'late A'));
  b.detach();
});
