import test from 'node:test';
import assert from 'node:assert/strict';
import {ProjectWindow} from '../project-window.js';
import {requestExecutor} from '../native-route.js';

test('a later header hook cannot re-address admitted mail between header inspection and provider dispatch', () => {
  const entries = [],
    controller = new AbortController();
  const manager = {getSessionId: () => 'session', getBranch: () => entries, getEntries: () => entries};
  const pi = {
    appendEntry(customType, data) {
      entries.push({type: 'custom', id: entries.length, customType, data});
    },
  };
  const ctx = {
    sessionManager: manager,
    model: {provider: 'fixture', id: 'm', api: 'openai-completions', baseUrl: 'https://fixture.invalid'},
    modelRegistry: {
      getRegisteredProviderIds: () => [],
      isUsingOAuth: () => false,
      getProviderAuthStatus: () => ({configured: true, source: 'environment', label: 'SYNTHETIC_KEY'}),
    },
    abort: () => controller.abort(),
    signal: controller.signal,
    ui: {notify() {}},
  };
  const config = {secret: 'fixture-registration'};
  const w = new ProjectWindow(pi, ctx, '/unused', '/unused', config, '/unused', 'fixture', {});
  const headers = {Authorization: 'Bearer fixture-one'};
  w.offered({
    coordinator_branch: entries[0].data.id,
    coordinator_receipt: 'fixture-receipt',
    coordinator_executor: requestExecutor(config.secret, ctx, headers),
  });
  w.inspectHeaders(headers, ctx);
  assert.equal(controller.signal.aborted, false);
  headers.Authorization = 'Bearer fixture-two';
  w.beforePayload(ctx);
  assert.equal(controller.signal.aborted, true);
  assert.deepEqual(
    entries.filter((x) => x.customType === 'bax.pi.withheld').map((x) => x.data),
    [{receipt: 'fixture-receipt'}]
  );
  assert(!JSON.stringify(entries).includes('Bearer'));
});
