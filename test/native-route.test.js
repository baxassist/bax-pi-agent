import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile, symlink} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {nativeBranch, sdkExecutor, requestExecutor} from '../native-route.js';

test('native branch lease survives plain resume but not a fork, ambiguous sibling, or explicit tree move', () => {
  let session = 'original',
    path = [],
    all = [];
  const manager = {getSessionId: () => session, getEntries: () => all, getBranch: () => path};
  const pi = {
    appendEntry(customType, data) {
      const e = {id: 'n' + all.length, parentId: path.at(-1)?.id ?? null, type: 'custom', customType, data};
      path.push(e);
      all.push(e);
    },
  };
  const first = nativeBranch(pi, manager);
  assert.equal(nativeBranch(pi, manager), first);
  all.push({id: 'sibling', parentId: path.at(-1).id});
  const split = nativeBranch(pi, manager);
  assert.notEqual(first, split);
  assert.notEqual(nativeBranch(pi, manager, true), split);
  const before = path.at(-1).data.id;
  session = 'fork';
  assert.notEqual(nativeBranch(pi, manager), before);
});
test('verified route is keyed by effective credential, header set, destination and model; unobservable auth stays unavailable', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bax-owned-route-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const env = 'BAX_PI_SCOPE_TEST_ONLY',
    secret = 'synthetic-registration';
  process.env[env] = 'synthetic-A';
  t.after(() => delete process.env[env]);
  const model = {
    provider: 'fixture',
    api: 'openai-completions',
    id: 'fixture',
    baseUrl: 'https://fixture.invalid/v1',
  };
  const registry = {
    getRegisteredProviderIds: () => [],
    isUsingOAuth: () => false,
    getProviderAuthStatus: () => ({source: 'environment', configured: true, label: env}),
    getApiKeyAndHeaders() {
      assert.fail('must not resolve or execute configured auth');
    },
  };
  const ctx = {model, modelRegistry: registry},
    file = join(dir, 'models.json');
  const config = {baseUrl: model.baseUrl, apiKey: '$' + env, authHeader: true, models: [{id: model.id}]};
  const save = async (o) => writeFile(file, JSON.stringify({providers: {fixture: o}}), {mode: 0o600});
  await save(config);
  const a = await sdkExecutor(secret, ctx, file);
  assert.match(a, /^[a-f0-9]{64}$/);
  assert.equal(a, requestExecutor(secret, ctx, {Authorization: 'Bearer synthetic-A'}));
  assert.notEqual(
    a,
    requestExecutor(secret, ctx, {Authorization: 'Bearer synthetic-A', 'x-tenant': 'other'})
  );
  assert.equal(
    requestExecutor(secret, ctx, {Authorization: 'Bearer synthetic-A', authorization: 'Bearer synthetic-B'}),
    null
  );
  process.env[env] = 'synthetic-B';
  assert.notEqual(await sdkExecutor(secret, ctx, file), a);
  for (const c of [
    {...config, headers: {'X-Tenant': '!not-to-be-run'}},
    {...config, apiKey: '!not-to-be-run'},
    {...config, authHeader: false},
    {...config, baseUrl: 'https://different.invalid/v1'},
  ]) {
    await save(c);
    assert.equal(await sdkExecutor(secret, ctx, file), null);
  }
  await save(config);
  const other = join(dir, 'link.json');
  await symlink(file, other);
  assert.equal(await sdkExecutor(secret, ctx, other), null);
  registry.getRegisteredProviderIds = () => ['fixture'];
  assert.equal(await sdkExecutor(secret, ctx, file), null);
});
