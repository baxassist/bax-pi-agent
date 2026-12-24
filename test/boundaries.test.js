import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdtemp, mkdir, link, rename, readFile, rm, writeFile, symlink, stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {files} from '../project.js';
import {materialize, taskContent} from '../conversation.js';
import {Relay} from '../relay.js';
import {Voice} from '../voice.js';
import {PowerGuard} from '../power.js';

test('unsupported power never starts a subprocess or claims a working assertion', async () => {
  const p = new PowerGuard('linux');
  assert.deepEqual(p.status(), {supported: false, enabled: false, active: false, error: ''});
  assert.match((await p.set(true)).error, /только на macOS/);
  assert.equal(p.status().active, false);
  await p.close();
});

test('index listing and read never open a symlink, secret, untracked or oversized file', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bax-files-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  execFileSync('git', ['init', '-q', dir]);
  for (const [name, text] of [
    ['one', 'indexed'],
    ['.env', 'not returned'],
    ['big', 'x'.repeat(262145)],
  ])
    await writeFile(join(dir, name), text);
  await symlink('.env', join(dir, 'link'));
  execFileSync('git', ['-C', dir, 'add', '--', '.']);
  await writeFile(join(dir, 'one'), 'uncommitted');
  await writeFile(join(dir, 'other'), 'untracked');
  assert.deepEqual((await files(dir)).paths, ['big', 'one']);
  assert.equal((await files(dir, 'one')).text, 'uncommitted');
  assert.equal((await files(dir, 'one')).source, 'working_tree');
  assert.equal((await files(dir, 'one', 'index')).text, 'indexed');
  for (const name of ['big', 'link', '.env', 'other', '../one'])
    for (const source of ['index', 'working_tree']) assert.ok((await files(dir, name, source)).error);
  await mkdir(join(dir, 'nested'));
  await writeFile(join(dir, 'nested', 'file'), 'indexed');
  execFileSync('git', ['-C', dir, 'add', 'nested/file']);
  await rename(join(dir, 'nested'), join(dir, 'private-dir'));
  await symlink('private-dir', join(dir, 'nested'));
  assert.ok((await files(dir, 'nested/file')).error);
  assert.equal((await files(dir, 'nested/file', 'index')).text, 'indexed');
  await rm(join(dir, 'one'));
  await link(join(dir, '.env'), join(dir, 'one'));
  assert.ok((await files(dir, 'one')).error);
});
test('documents have private independent files; traversal and mixed invalid sets reject before writing', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bax-doc-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const doc = {name: 'notes.txt', mime: 'text/plain', data: Buffer.from('test').toString('base64')};
  const run = (attachments) => taskContent({rid: randomUUID(), text: 'read', attachments});
  assert.throws(() => run([doc, {...doc, name: '../test'}]));
  const parts = await materialize(run([doc, doc]), dir);
  assert.notEqual(parts[1].text, parts[2].text);
  for (const part of parts.slice(1)) {
    const path = JSON.parse(part.text.slice(part.text.indexOf(': ') + 2));
    assert.equal(await readFile(path, 'utf8'), 'test');
    assert.equal((await stat(path)).mode & 0o777, 0o600);
  }
});
test('a rejected or stale socket cannot accept tasks; fatal credential errors do not retry', () => {
  const states = [],
    frames = [];
  let peer;
  class Socket {
    readyState = 1;
    bufferedAmount = 0;
    constructor() {
      peer = this;
    }
    close() {
      this.readyState = 3;
      this.onclose?.();
    }
    send() {}
  }
  const link = new Relay(
    {url: 'ws://localhost/agent', key_id: 'key', agent: 'a', secret: 'test'},
    {},
    {ready() {}, status: (s) => states.push(s), frame: (f) => frames.push(f)},
    Socket
  );
  link.start();
  const old = peer;
  peer.onmessage({data: JSON.stringify({v: 1, type: 'error', code: 'wrong_engine'})});
  assert.deepEqual(states, ['wrong_engine']);
  assert.equal(link.send, undefined);
  link.start();
  old.onmessage({data: JSON.stringify({v: 1, type: 'run', text: 'not submitted'})});
  link.stop();
  assert.deepEqual(frames, []);
});
test('busy retry is bounded, cancellable and only for an authenticated selection handoff', t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const peers = [], states = [];
  class Socket {
    readyState = 1;
    bufferedAmount = 0;
    constructor() { peers.push(this); }
    send() {}
    close() { this.readyState = 3; this.onclose(); }
    receive(fields) { this.onmessage({data: JSON.stringify({v: 1, ...fields})}); }
  }
  let pending = true;
  const link = new Relay({url: 'ws://localhost/agent', secret: 'test', key_id: 'key', agent: 'a'}, {}, {
    pendingSelection: () => pending, status: state => states.push(state),
    ready: () => assert.fail('rejected socket became ready'), frame: () => assert.fail('stale command'),
  }, Socket);
  t.after(() => link.stop());
  const reject = (fields = {}, challenge = true) => {
    const peer = peers.at(-1);
    if (challenge) peer.receive({type: 'challenge', nonce: 'fixture', ts: 1});
    peer.receive({type: 'error', source: 'relay', scope: 'connection', code: 'agent_busy', ...fields});
    peer.receive({type: 'ready', agent: 'a'});
  };
  link.start();
  for (const delay of [1000, 2000, 4000]) {
    const count = peers.length;
    reject();
    assert.equal(states.at(-1), 'connecting');
    t.mock.timers.tick(delay);
    assert.equal(peers.length, count + 1);
  }
  reject(); t.mock.timers.tick(60000);
  assert.equal(peers.length, 4); assert.equal(states.at(-1), 'agent_busy');
  link.start(); reject(); link.stop(); t.mock.timers.tick(60000);
  assert.equal(peers.length, 5);
  for (const [selecting, challenge, fields] of [
    [false, true, {}], [true, false, {}], [true, true, {source: null}], [true, true, {scope: 'session'}],
    [true, true, {code: 'unauthorized'}], [true, true, {code: 'agent_taken'}],
  ]) {
    pending = selecting;
    link.start(); const count = peers.length;
    reject(fields, challenge); t.mock.timers.tick(60000);
    assert.equal(peers.length, count); assert.equal(states.at(-1), fields.code ?? 'agent_busy');
  }
});
test('restored voice status never guesses completion or replays an unknown turn', () => {
  const entries = [],
    f = {rid: randomUUID(), client_id: randomUUID()};
  f.voice_job_id = f.rid;
  const voice = new Voice(
    (customType, data) => entries.push({type: 'custom', customType, data}),
    () => {}
  );
  assert.equal(voice.admit(f), true);
  voice.start(f.client_id);
  assert.equal(voice.lookup(f).status, 'queued');
  const turn = randomUUID();
  voice.start(f.client_id, turn);
  assert.equal(voice.lookup(f).turn_id, turn);
  voice.restore(entries);
  assert.equal(voice.lookup(f).status, 'unknown');
  assert.equal(voice.admit(f), false);
  assert.equal(voice.lookup(f).turn_id, turn);
});
test('two voice receipts in one native run settle together; one terminal frame', () => {
  const frames = [],
    entries = [],
    turn = randomUUID();
  const voice = new Voice(
    (customType, data) => entries.push({type: 'custom', customType, data}),
    (type, data) => frames.push({type, ...data})
  );
  const clients = [randomUUID(), randomUUID()];
  for (const client_id of clients) {
    const rid = randomUUID();
    assert.ok(voice.admit({rid, voice_job_id: rid, client_id}));
    voice.start(client_id, turn);
  }
  assert.ok(voice.finish('completed'));
  assert.equal(voice.finish('completed'), false);
  assert.equal(frames.filter((f) => f.type === 'done' && f.turn_id === turn).length, 1);
  voice.restore(entries);
  for (const client_id of clients)
    assert.deepEqual(voice.lookup({rid: 'query', client_id}), {
      rid: 'query',
      client_id,
      status: 'completed',
      turn_id: turn,
    });
});
