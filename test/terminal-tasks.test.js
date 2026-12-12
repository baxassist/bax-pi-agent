import test from 'node:test';
import assert from 'node:assert/strict';
import {TerminalTasks} from '../terminal-tasks.js';

test('terminal cancellation owns an operation, not a pid; a racing normal exit is not a stop receipt', async () => {
  const t = new TerminalTasks(),
    scope = {session: 'a', executor: 'one', branch: 'root'};
  let resolve, signal;
  const done = t
    .operations(scope, {
      exec: (_cmd, _cwd, opts) => {
        signal = opts.signal;
        return new Promise((ok) => {
          resolve = ok;
        });
      },
    })
    .exec('private command', '/tmp', {});
  const [row] = t.list(scope);
  assert.equal(row.status, 'running');
  assert.ok(!JSON.stringify(row).includes('private command'));
  for (const other of [
    {...scope, session: 'b'},
    {...scope, executor: 'two'},
    {...scope, branch: 'fork'},
  ]) {
    assert.deepEqual(t.list(other), []);
    assert.equal(await t.stop(other, row.task_id), false);
  }
  assert.equal(signal.aborted, false);
  const stop = t.stop(scope, row.task_id);
  assert.equal(signal.aborted, true);
  resolve({exitCode: 0});
  assert.equal(await stop, false);
  await done;
  assert.equal(t.list(scope)[0].status, 'completed');
  assert.equal(await t.stop(scope, row.task_id), false);
});
