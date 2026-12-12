import test from 'node:test';
import {dispatchProof} from '../queue-payload.js';
import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp, readdir, readFile, rm, stat} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {CoordinatorQueue} from '../coordinator-queue.js';

const registration = {
  agent: 'agent-A',
  key_id: 'key-A',
  install_id: 'install-A',
  url: 'wss://example.test/agent',
};
const next = {
  session: 'session-A',
  branch: 'branch-A',
  executor: 'account-A/provider/model',
  turn: null,
  kind: 'next',
};
const correction = {...next, turn: 'run-A', kind: 'correction'};
const task = {
  client: 'client-A',
  text: 'private-test-message-6558',
  attachments: [{mime: 'image/png', name: 'proof.png', data: 'aGVsbG8='}],
};

if (process.env.BAX_QUEUE_TEST_WORKER === '1' && process.send) {
  const q = new CoordinatorQueue(process.argv[2], registration);
  process.on('message', ([method, ...args]) => process.send(q[method](...args)));
  process.send('ready');
} else
  test('coordinator queue: SIGKILL before and after dispatch; exactly one claim, no archive or retarget', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'bax-owned-queue-'));
    t.after(() => rm(dir, {recursive: true, force: true}));
    async function start() {
      const child = fork(new URL(import.meta.url), [dir], {
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        env: {...process.env, BAX_QUEUE_TEST_WORKER: '1'},
        execArgv: [],
      });
      const done = once(child, 'exit');
      const kill = async () => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await done;
      };
      t.after(kill);
      async function recv() {
        return Promise.race([
          once(child, 'message').then(([v]) => v),
          done.then(() => {
            throw Error('queue worker exited');
          }),
        ]);
      }
      assert.equal(await recv(), 'ready');
      return {
        kill,
        async call(method, ...args) {
          const result = recv();
          child.send([method, ...args]);
          return result;
        },
      };
    }
    let owner = await start();
    assert.equal(await owner.call('enqueue', next, task), 'queued');
    await owner.kill();
    owner = await start();
    const other = await start();
    for (const wrong of [
      {...next, session: 'session-B'},
      {...next, executor: 'account-B/provider/model'},
      {...next, branch: 'branch-B'},
      correction,
    ])
      assert.equal(await owner.call('take', wrong), null);
    assert.equal(await owner.call('enqueue', next, task), 'queued');
    assert.equal(await owner.call('enqueue', next, {...task, attachments: []}), 'conflict');
    assert.equal(await owner.call('enqueue', {...next, session: 'session-B'}, task), 'conflict');
    assert.equal(await owner.call('enqueue', next, {...task, client: 'second'}), 'queued');
    const claims = (await Promise.all([owner.call('take', next), other.call('take', next)])).filter(Boolean);
    assert.equal(claims.length, 1);
    const [mail] = claims;
    const proof = dispatchProof({...mail, address: next});
    assert.equal(mail.text, task.text);
    assert.deepEqual(mail.attachments, task.attachments);
    await owner.kill();
    await other.kill();
    owner = await start();
    assert.equal(await owner.call('take', next), null);
    assert.equal(await owner.call('enqueue', next, task), 'uncertain');
    assert.equal(await owner.call('settle', next, task.client, 'wrong', 'accepted', proof), false);
    assert.equal(await owner.call('settle', correction, task.client, mail.digest, 'accepted', proof), false);
    assert.equal(await owner.call('settle', next, task.client, mail.digest, 'accepted'), false);
    assert.equal(await owner.call('settle', next, task.client, mail.digest, 'accepted', 'other'), false);
    assert.equal(await owner.call('settle', next, task.client, mail.digest, 'accepted', proof), true);
    assert.equal(await owner.call('settle', next, task.client, mail.digest, 'accepted', proof), false); // no second notification
    assert.equal(await owner.call('settle', next, task.client, mail.digest, 'rejected', proof), false);
    assert.equal(await owner.call('enqueue', next, task), 'accepted');
    // The same remote command can return when the formerly idle worker is now busy.
    // The new local classification is not a change to the original request body.
    assert.equal(await owner.call('enqueue', correction, task), 'accepted');
    const second = await owner.call('take', next);
    assert.equal(second.client, 'second');
    assert.equal(
      await owner.call(
        'settle',
        next,
        'second',
        second.digest,
        'accepted',
        dispatchProof({...second, address: next})
      ),
      true
    );
    const follow = {...task, client: 'correction-1'};
    assert.equal(await owner.call('enqueue', correction, follow), 'queued');
    assert.equal(await owner.call('take', {...correction, turn: 'run-B'}), null);
    assert.equal(await owner.call('discardQueued', correction), 1);
    assert.equal(await owner.call('enqueue', correction, follow), 'rejected');
    await owner.kill();
    const [namespace] = await readdir(dir);
    const folder = join(dir, namespace);
    assert.equal((await stat(folder)).mode & 0o777, 0o700);
    for (const name of await readdir(folder)) {
      const path = join(folder, name);
      assert.equal((await stat(path)).mode & 0o077, 0);
      const bytes = await readFile(path);
      assert.equal(bytes.includes(task.text), false);
      assert.equal(bytes.includes(task.attachments[0].data), false);
    }
    const different = new CoordinatorQueue(dir, {...registration, key_id: 'key-B'});
    try {
      assert.equal(different.enqueue(next, task), 'queued');
    } finally {
      different.close();
    }
  });
