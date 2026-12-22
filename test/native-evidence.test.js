import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {CoordinatorQueue} from '../coordinator-queue.js';
import {workerMessage} from '../conversation.js';
import {ProjectOwner} from '../project-owner.js';
import {offerNativeNext, reconcileNative} from '../native-delivery.js';
import {queuePayload, payloadDigest, dispatchProof} from '../queue-payload.js';

const address = {
  session: randomUUID(),
  executor: 'verified-test',
  branch: 'root-test',
  kind: 'next',
  turn: null,
};
const mail = {
  client: randomUUID(),
  text: 'original',
  attachments: [],
  voiceJob: null,
  dispatch: randomUUID(),
  address,
};
mail.digest = payloadDigest(queuePayload(mail.text, [], null));
test('native offer does not dispatch a modified payload or a claim returned across an invalidated route', async () => {
  let offers = 0,
    claims = 0;
  const pi = {
    sendMessage() {
      offers++;
    },
  };
  const worker = {
    claim: () => {
      claims++;
      return mail;
    },
  };
  assert.equal(await offerNativeNext(pi, worker, () => ({...address, executor: null})), false);
  assert.equal(claims, 0);
  assert.equal(await offerNativeNext(pi, {claim: () => ({...mail, text: 'modified'})}, () => address), false);
  let reads = 0;
  assert.equal(
    await offerNativeNext(pi, worker, () => (++reads < 3 ? address : {...address, executor: 'changed'})),
    false
  );
  assert.equal(offers, 0);
});
test('native recovery needs the active branch AND disk AND the exact original dispatch; v2 uncertainty stays blocked after upgrade', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bax-owned-witness-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const file = join(dir, 'native.jsonl'),
    proof = dispatchProof(mail);
  const row = {seq: 1, client: mail.client, address, digest: mail.digest, verifier: payloadDigest(proof)};
  const entry = {
    id: 'a1234567',
    type: 'custom_message',
    customType: 'bax.pi.task',
    details: {rid: mail.client, coordinator_receipt: proof},
  };
  let branch = [entry],
    observed = [],
    current = true;
  const manager = {getSessionId: () => address.session, getBranch: () => branch, getSessionFile: () => file};
  const worker = {
    unconfirmed: () => [row],
    settle: (r) => {
      observed.push(r);
      return true;
    },
  };
  const restore = () => reconcileNative(manager, worker, () => current);
  const disk = (session, ...entries) =>
    writeFile(
      file,
      [{type: 'session', id: session}, ...entries].map((e) => JSON.stringify(e)).join('\n') + '\n'
    );
  assert.equal(await restore(), 0); // absent file
  await disk(randomUUID(), entry);
  assert.equal(await restore(), 0);
  await disk(address.session, entry);
  branch = [];
  assert.equal(await restore(), 0); // sibling only
  branch = [entry];
  await disk(address.session, {...entry, id: 'b7654321'});
  assert.equal(await restore(), 0);
  await disk(address.session, {
    ...entry,
    details: {...entry.details, coordinator_receipt: dispatchProof({...mail, dispatch: randomUUID()})},
  });
  assert.equal(await restore(), 0);
  await disk(address.session, {...entry, type: 'custom', customType: 'bax.pi.intent'});
  assert.equal(await restore(), 0);
  await disk(address.session, entry);
  assert.equal(await restore(), 1);
  assert.deepEqual(observed, [{...row, proof}]);
  const registration = {agent: 'agent', key_id: 'key', install_id: 'install', url: 'test'};
  const owner = new ProjectOwner(dir, registration);
  try {
    const a = owner.attach(address.session), b = owner.attach(randomUUID());
    owner.report(a, address);
    assert.equal(owner.enqueue(a.session, 'next', mail), 'queued');
    const claim = owner.claim(a, 'next');
    const native = {...entry, content: mail.text, details: {...entry.details, coordinator_receipt: dispatchProof(claim)}};
    await disk(a.session, native);
    branch = [native];
    const echoed = [];
    const verified = {
      isCurrent: () => true, // same IPC lease and branch
      unconfirmed: after => owner.unconfirmed(a, after),
      settle: (receipt, outcome) => {
        const ok = owner.settle(a, receipt, outcome);
        current = false; // a new turn starts while the ACK is in transit
        return ok;
      },
      live: (type, row) => echoed.push({type, row}),
    };
    assert.equal(await reconcileNative(manager, verified, () => current), 1);
    assert.equal(echoed.length, 1);
    const [{type, row: canonical}] = echoed;
    assert.equal(type, 'message');
    assert.equal(canonical.rid, undefined);
    assert.doesNotMatch(JSON.stringify(canonical), /coordinator_receipt|queueWitness/);
    const frame = workerMessage(canonical);
    assert.equal(owner.echo(a, frame).rid, mail.client);
    assert.equal(owner.echo(b, frame).rid, undefined);
    assert.equal(owner.echo(a, {...frame, queueWitness: {...frame.queueWitness, client: randomUUID()}}).rid, undefined);
    assert.equal(owner.echo(a, {...frame, queueWitness: {...frame.queueWitness, verifier: '0'.repeat(64)}}).rid, undefined);
    assert.equal(owner.echo(a, frame).queueWitness, undefined);
  } finally { owner.close(); }
  const legacy = {...registration, key_id: 'legacy'};
  let q = new CoordinatorQueue(dir, legacy);
  q.enqueue(address, mail);
  q.take(address);
  q.close();
  const namespace = 'queue-' + payloadDigest(JSON.stringify([legacy.agent, legacy.key_id, legacy.install_id, legacy.url]));
  const db = new DatabaseSync(join(dir, namespace, 'delivery.sqlite'));
  db.exec('DROP TABLE dispatch');
  db.close(); // actual v2 schema
  q = new CoordinatorQueue(dir, legacy);
  try {
    const [old] = q.unconfirmed(address);
    assert.equal(old.verifier, null);
    assert.equal(q.take(address), null);
    assert.equal(q.settle(address, old.client, old.digest, 'accepted', proof), false);
    assert.equal(q.enqueue(address, mail), 'uncertain');
  } finally {
    q.close();
  }
});
