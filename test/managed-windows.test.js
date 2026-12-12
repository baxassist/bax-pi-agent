import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp, mkdir, realpath, readFile, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {bindingFile, save} from '../registration.js';
import {childArgs, localFlags} from '../managed-profile.js';
import {issueTicket, permission, ticket, recordResume, resumeTicket} from '../managed-admission.js';

test('new has no CLI trust escalation, parent session, hidden key override, prompt or guessed policy', () => {
  const child = randomUUID(),
    parent = randomUUID();
  const flags = localFlags([
    '--session-id',
    parent,
    '--mode',
    'rpc',
    '--offline',
    '--no-extensions',
    '-e',
    '/plugin',
    '--tools',
    'read,grep',
    '--thinking',
    'low',
  ]);
  assert.deepEqual(flags, ['--offline', '--no-extensions', '-e', '/plugin', '--tools', 'read,grep']);
  const args = childArgs(
    {flags, agentDir: '/config', sessionDir: '/sessions', model: 'test/model', effort: 'low'},
    child,
  );
  assert.ok(args.includes(child));
  assert.ok(!args.includes(parent));
  for (const unsafe of [
    ['--no-session'],
    ['--fork'],
    ['--api-key', 'not-a-key'],
    ['--trust'],
    ['a prompt'],
    ['--extension', '--model'],
    ['--unknown'],
  ])
    assert.throws(() => localFlags(unsafe));
});
test('local grant and activation bind source key, executor, policy, trust, file and exactly one session', async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'bax-owned-grant-')));
  t.after(() => rm(base, {recursive: true, force: true}));
  const root = join(base, 'root'),
    cwd = join(base, 'project'),
    source = randomUUID(),
    session = randomUUID();
  await mkdir(cwd);
  const parentFile = await bindingFile(root, cwd, source),
    dir = dirname(parentFile),
    dest = await bindingFile(root, cwd, session);
  const config = await save(root, parentFile, {
    url: 'wss://fixture.invalid/agent',
    key_id: randomUUID(),
    agent: randomUUID(),
    secret: 'test-only-registration-secret',
    mode: 'project',
  });
  const p = {tools: ['read'], cwd, sessionDir: base, executor: 'a'.repeat(64), gates: true, trusted: false};
  const params = {
    root,
    cwd,
    source,
    session,
    config,
    profile: p,
    executor: p.executor,
    feed: 'private instruction',
  };
  await assert.rejects(issueTicket(params));
  assert.equal(await permission(dir, config, p, 'enable'), true);
  for (const patch of [
    {executor: 'b'.repeat(64)},
    {tools: ['read', 'write']},
    {gates: false},
    {trusted: true},
  ])
    assert.equal(await permission(dir, config, {...p, ...patch}), false);
  const once = await issueTicket(params);
  await assert.rejects(issueTicket(params));
  await assert.rejects(ticket(root, cwd, session));
  assert.equal((await ticket(root, cwd, session, once.nonce)).data.source, source);
  await assert.rejects(ticket(root, cwd, session, once.nonce));
  await once.activate();
  await assert.rejects(ticket(root, cwd, session, randomUUID()));
  assert.equal((await ticket(root, cwd, session)).data.feed, params.feed);
  assert.equal(await ticket(root, cwd, randomUUID()), null);
  const path = join(base, 'native.jsonl');
  await writeFile(path, 'test metadata\n', {mode: 0o600});
  const ctx = {cwd, sessionManager: {getSessionFile: () => path, getSessionId: () => session}};
  await recordResume(root, ctx, source, config, p, params.feed);
  const resume = await resumeTicket(root, cwd, session, config, p);
  assert.equal(resume.path, path);
  assert.equal((await ticket(root, cwd, session, resume.nonce)).resumed, true);
  await assert.rejects(ticket(root, cwd, session, resume.nonce));
  await permission(dir, config, p, 'disable');
  await assert.rejects(resumeTicket(root, cwd, session, config, p));
  const raw = await readFile(dest + '.managed', 'utf8');
  assert.ok(!raw.includes(config.secret));
  await writeFile(dest + '.managed', raw.replace(params.feed, 'different instruction'));
  await assert.rejects(ticket(root, cwd, session));
});
