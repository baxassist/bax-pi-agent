import test from 'node:test';
import assert from 'node:assert/strict';
import {catalogReader} from '../model-catalog.js';

test('only concurrent opens share catalog refresh; failure is labelled and reopening tries again', async () => {
  let calls = 0;
  const read = catalogReader(() => ({
    async refresh({signal}) {
      assert.equal(signal.aborted, false);
      if (++calls === 1) throw Error('internal fixture detail');
      return {errors: new Map()};
    },
  }));
  const [a, b] = await Promise.all([read(), read()]);
  assert.equal(calls, 1);
  assert.equal(a, b);
  assert.match(a, /последний доступный список/);
  assert.ok(!a.includes('internal fixture detail'));
  assert.equal(await read(), undefined);
  assert.equal(calls, 2);
});
