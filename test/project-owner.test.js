import test from 'node:test';
import {dispatchProof} from '../queue-payload.js';
import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ProjectOwner} from '../project-owner.js';

const registration = {
  agent: 'agentA',
  install_id: 'installation',
  key_id: 'keyA',
  url: 'wss://example.test/agent',
};
const trust = {branch: 'branch1', executor: 'account1/model1', turn: null};
const payload = {client: 'queued1', text: 'after the current turn'};
if (process.env.BAX_TEST_OWNER === '1' && process.send) {
  const owner = new ProjectOwner(process.argv[2], registration),
    leases = new Map();
  process.on('message', ([method, ...args]) => {
    const [window, ...input] = args;
    switch (method) {
      case 'attach':
        leases.set(window, owner.attach(...input));
        break;
      case 'report':
        owner.report(leases.get(window), ...input);
        break;
      case 'detach':
        owner.detach(leases.get(window));
        break;
      case 'update':
        return process.send(owner.update(leases.get(window), ...input));
      case 'claim':
        return process.send(owner.claim(leases.get(window), ...input));
      case 'settle':
        return process.send(owner.settle(leases.get(window), ...input));
      case 'select':
        return process.send(owner.select(...args));
      case 'enqueue':
        return process.send(owner.enqueue(...args));
      case 'list':
        return process.send(owner.list());
      default:
        throw Error('unexpected fixture command');
    }
    process.send('ok');
  });
  process.send('ready');
} else
  test('one elected owner survives first worker detach; restart with B first preserves A selection and mail', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'bax-owned-project-'));
    t.after(() => rm(dir, {recursive: true, force: true}));
    async function start() {
      const p = fork(new URL(import.meta.url), [dir], {
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        env: {...process.env, BAX_TEST_OWNER: '1'},
        execArgv: [],
      });
      const exit = once(p, 'exit');
      const kill = async () => {
        if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL');
        await exit;
      };
      t.after(kill);
      async function read() {
        return (await once(p, 'message', {signal: AbortSignal.timeout(4000)}))[0];
      }
      assert.equal(await read(), 'ready');
      return {
        kill,
        async call(method, ...args) {
          const result = read();
          p.send([method, ...args]);
          return result;
        },
      };
    }
    let owner = await start();
    assert.throws(() => new ProjectOwner(dir, registration), /locked/);
    await owner.call('attach', 'win1', 'A');
    await owner.call('attach', 'win2', 'B');
    assert.equal(await owner.call('update', 'win1', true), false, 'a second window still uses this owner');
    await owner.call('report', 'win1', {...trust, turn: 'run1'});
    await owner.call('report', 'win2', trust);
    assert.equal(await owner.call('enqueue', 'A', 'next', payload), 'queued');
    assert.equal(await owner.call('claim', 'win1', 'next'), null);
    assert.equal(await owner.call('select', 'X', 'B'), false);
    assert.equal(await owner.call('select', 'A', 'B'), true);
    await owner.call('detach', 'win1');
    assert.equal(await owner.call('claim', 'win2', 'next'), null);
    assert.equal(await owner.call('enqueue', 'A', 'next', payload), 'stale_selection');
    await owner.call('attach', 'win3', 'A');
    assert.equal(await owner.call('select', 'B', 'A'), true);
    await owner.kill();
    owner = await start();
    await owner.call('attach', 'win4', 'B');
    assert.deepEqual(await owner.call('list'), {selected: 'A', live: ['B']});
    await owner.call('attach', 'win5', 'A');
    await owner.call('report', 'win5', {...trust, executor: null});
    assert.equal(await owner.call('claim', 'win5', 'next'), null);
    await owner.call('report', 'win5', trust);
    await owner.call('detach', 'win4');
    assert.equal(await owner.call('update', 'win5', true), false, 'payload still awaiting dispatch');
    const mail = await owner.call('claim', 'win5', 'next');
    assert.equal(
      await owner.call('update', 'win5', true),
      false,
      'lost receipt cannot be discarded during an upgrade'
    );
    await owner.call('attach', 'win4', 'B');
    assert.equal(mail.text, payload.text);
    mail.proof = dispatchProof(mail); // Controlled worker; the native test must read the persisted entry.
    await owner.call('report', 'win4', trust);
    assert.equal(await owner.call('settle', 'win4', mail, 'accepted'), false);
    assert.equal(await owner.call('settle', 'win5', mail, 'accepted'), true);
    assert.equal(await owner.call('enqueue', 'A', 'next', payload), 'accepted');
    assert.equal(await owner.call('claim', 'win5', 'next'), null);
    await owner.call('report', 'win5', {...trust, turn: 'new turn'});
    const correction = {...payload, client: 'correction1'};
    assert.equal(await owner.call('enqueue', 'A', 'correction', correction), 'queued');
    await owner.call('report', 'win5', {...trust, turn: 'different turn'});
    assert.equal(await owner.call('claim', 'win5', 'correction'), null);
    await owner.call('report', 'win5', {...trust, turn: 'new turn'});
    assert.equal(await owner.call('enqueue', 'A', 'correction', correction), 'rejected');
    // A message after the last turn_end was never offered. Only a positive
    // settlement from this exact lease can move it to the idle queue.
    const late = {...payload, client:'late'}, issued = {...payload, client:'issued'};
    await owner.call('enqueue', 'A', 'correction', issued);
    const uncertain = await owner.call('claim', 'win5', 'correction');
    await owner.call('enqueue', 'A', 'correction', late);
    await owner.call('report', 'win5', {...trust, completedTurn:'new turn'});
    assert.equal(await owner.call('enqueue', 'A', 'next', issued), 'uncertain');
    const deferred = await owner.call('claim', 'win5', 'next');
    assert.equal(deferred?.client, late.client);
    for (const claim of [uncertain, deferred]) {
      claim.proof = dispatchProof(claim);
      assert.equal(await owner.call('settle', 'win5', claim, 'accepted'), true);
    }
    assert.equal(await owner.call('claim', 'win5', 'next'), null);
    for (const [id, evidence] of [['aborted', {}], ['stale', {completedTurn:'other'}],
      ['changed', {completedTurn:'active', executor:'other account'}]]) {
      await owner.call('report', 'win5', {...trust, turn:'active'});
      await owner.call('enqueue', 'A', 'correction', {...payload, client:id});
      await owner.call('report', 'win5', {...trust, ...evidence});
      assert.equal(await owner.call('claim', 'win5', 'next'), null);
    }
    await owner.call('report', 'win5', trust);
    const pending = {...payload, client: 'before-account-switch'};
    assert.equal(await owner.call('enqueue', 'A', 'next', pending), 'queued');
    await owner.kill();
    owner = await start();
    await owner.call('attach', 'win6', 'A');
    await owner.call('report', 'win6', {...trust, executor: 'other account'});
    assert.equal(await owner.call('claim', 'win6', 'next'), null);
    await owner.call('report', 'win6', trust);
    assert.equal(await owner.call('enqueue', 'A', 'next', pending), 'rejected');
    assert.equal(await owner.call('update', 'win6', true), true);
    assert.equal(
      await owner.call('enqueue', 'A', 'next', {...payload, client: 'during-upgrade'}),
      'updating'
    );
    assert.equal(await owner.call('update', 'win6', false), true);
    assert.equal(await owner.call('enqueue', 'A', 'next', {...payload, client: 'after-upgrade'}), 'queued');
    await owner.kill();
  });
