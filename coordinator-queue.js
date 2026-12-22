// Local coordinator only. The caller derives the directory from the trusted project + registration,
// and the address from the registered worker, never from a model path or a text supplied by relay.
import {createHash, randomUUID} from 'node:crypto';
import {chmodSync, lstatSync, mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {queuePayload, payloadDigest, dispatchProof} from './queue-payload.js';

const hash = (value) => createHash('sha256').update(value).digest('hex');
const maxBytes = 24 * 1024 * 1024;
const token = (s) => typeof s === 'string' && s.length > 0 && s.length <= 512;
function routeKey({session, branch, executor, turn, kind}) {
  if (
    ![session, branch, executor].every(token) ||
    !['next', 'correction'].includes(kind) ||
    (kind === 'correction' ? !token(turn) : turn !== null)
  )
    throw Error('Incomplete queue address');
  return JSON.stringify([session, branch, executor, kind, turn]);
}

// One DB per registration in an already private directory for this project. The queue is
// NOT an archive. Before handing anything to a worker, commit a payload-free intent. A
// crash on either side of that boundary is unambiguous: still queued OR never auto-replay.
export class CoordinatorQueue {
  #db;
  #dir;
  #owner;
  constructor(parent, {agent, key_id, install_id, url}) {
    if (![agent, key_id, install_id, url].every(token)) throw Error('Incomplete registration identity');
    const dir = join(parent, 'queue-' + hash(JSON.stringify([agent, key_id, install_id, url])));
    mkdirSync(dir, {mode: 0o700, recursive: true});
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || stat.uid !== process.getuid() || stat.mode & 0o077)
      throw Error('Queue directory is not private');
    this.#dir = dir;
    const file = join(dir, 'delivery.sqlite');
    this.#db = new DatabaseSync(file);
    try {
      chmodSync(file, 0o600);
      this.#db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=DELETE; PRAGMA synchronous=EXTRA;
        PRAGMA fullfsync=ON; PRAGMA secure_delete=ON;
        CREATE TABLE IF NOT EXISTS project (id INTEGER PRIMARY KEY CHECK(id=1), selected TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS archived_window (session TEXT PRIMARY KEY, title TEXT NOT NULL, branch TEXT NOT NULL, executor TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS archived_launch (session TEXT PRIMARY KEY, policy TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS catalog_request (rid TEXT PRIMARY KEY, fingerprint TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS delivery (
          seq INTEGER PRIMARY KEY, client TEXT UNIQUE NOT NULL, route TEXT NOT NULL, digest TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('queued','uncertain','accepted','rejected')),
          payload BLOB, CHECK((payload IS NOT NULL) = (state='queued'))
        ); CREATE TABLE IF NOT EXISTS dispatch (seq INTEGER PRIMARY KEY, verifier TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS voice_binding(client TEXT PRIMARY KEY, job TEXT UNIQUE NOT NULL);
        CREATE INDEX IF NOT EXISTS waiting ON delivery(route, seq) WHERE state='queued';
        CREATE INDEX IF NOT EXISTS outstanding ON delivery(route) WHERE state='uncertain';`);
    } catch (e) {
      this.#db.close();
      throw e;
    }
  }
  #transaction(work) {
    const db = this.#db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work(db);
      db.exec('COMMIT');
      return result;
    } catch (e) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw e;
    }
  }
  // fingerprint only immutable task fields, not reconnection trace IDs or JSON object key order
  enqueue(address, {client, text, attachments = [], voiceJob = null, afterTurn}, activeTurn) {
    if (
      !token(client) ||
      (afterTurn !== undefined && (address.kind !== 'next' || !token(afterTurn) || !afterTurn.trim())) ||
      typeof text !== 'string' ||
      !Array.isArray(attachments) ||
      (voiceJob !== null && !token(voiceJob))
    )
      throw Error('Invalid queue payload');
    const route = routeKey(address);
    for (const {name = null, mime, data} of attachments) {
      if ((name !== null && !token(name)) || !token(mime) || typeof data !== 'string')
        throw Error('Invalid queued attachment');
    }
    const payload = queuePayload(text, attachments, voiceJob, afterTurn);
    if (payload.length > maxBytes) throw Error('Queue payload too large');
    const digest = payloadDigest(payload);
    return this.#transaction((db) => {
      const old = db.prepare('SELECT digest,route,state FROM delivery WHERE client=?').get(client);
      if (old) {
        if (old.digest !== digest) return 'conflict';
        if (old.route === route) return old.state;
        const [session, branch, executor] = JSON.parse(old.route);
        if (session !== address.session || branch !== address.branch || executor !== address.executor)
          return 'conflict';
        // Retry after this worker moved on to a different turn: return the receipt, never
        // replace its route or grant another claim. The first dispatch decision is final.
        return old.state === 'queued' ? 'bound_elsewhere' : old.state;
      }
      // Only a new intent requires a live predecessor. A replay after settlement
      // must recover the existing disposition without assigning another turn.
      if (afterTurn !== undefined && activeTurn !== afterTurn) return 'stale_turn';
      if (voiceJob && db.prepare('SELECT 1 FROM voice_binding WHERE job=?').get(voiceJob)) return 'conflict';
      const {n, bytes} = db
        .prepare(
          "SELECT count(*) n,coalesce(sum(length(payload)),0) bytes FROM delivery WHERE state='queued'"
        )
        .get();
      if (n >= 32 || bytes + payload.length > maxBytes) return 'full';
      db.prepare("INSERT INTO delivery(client,route,digest,state,payload) VALUES(?,?,?,'queued',?)").run(
        client,
        route,
        digest,
        payload
      );
      if (voiceJob) db.prepare('INSERT INTO voice_binding(client,job) VALUES(?,?)').run(client, voiceJob);
      return 'queued';
    });
  }
  // No fallback to a currently selected session/turn/account. If trusted executor identity
  // is unavailable, the caller cannot make a claim. Just switching windows never dispatches.
  take(address) {
    const route = routeKey(address);
    return this.#transaction((db) => {
      // Do not overtake an unconfirmed dispatch. A disconnected worker can return a
      // matching native receipt; until then leave later tasks intact in FIFO order.
      if (db.prepare("SELECT 1 FROM delivery WHERE route=? AND state='uncertain' LIMIT 1").get(route))
        return null;
      const row = db
        .prepare(
          "SELECT seq,client,digest,payload FROM delivery WHERE state='queued' AND route=? ORDER BY seq LIMIT 1"
        )
        .get(route);
      if (!row) return null;
      const payload = JSON.parse(Buffer.from(row.payload).toString('utf8'));
      db.prepare("UPDATE delivery SET state='uncertain',payload=NULL WHERE seq=?").run(row.seq);
      const dispatch = randomUUID();
      const proof = dispatchProof({address, client: row.client, digest: row.digest, dispatch});
      db.prepare('INSERT INTO dispatch(seq,verifier) VALUES(?,?)').run(row.seq, payloadDigest(proof));
      return {client: row.client, digest: row.digest, dispatch, ...payload};
    });
  }
  queuedText({session, branch, executor}) {
    // Read metadata only; queue payload and voice bindings never reach the chat UI.
    return this.#db.prepare(`SELECT client FROM delivery LEFT JOIN voice_binding USING(client)
      WHERE state='queued' AND job IS NULL
      AND json_extract(route,'$[0]')=? AND json_extract(route,'$[1]')=? AND json_extract(route,'$[2]')=?
      ORDER BY seq LIMIT 32`).all(session, branch, executor).map(({client}) => client);
  }
  unconfirmed({session, branch, executor}, after = 0) {
    if (!Number.isSafeInteger(after) || after < 0) throw Error('Invalid reconciliation cursor');
    // Never return text/attachments. Only a native receipt with this digest can settle it.
    return this.#db
      .prepare(
        `SELECT seq,client,digest,route,verifier,job FROM delivery LEFT JOIN dispatch USING(seq) LEFT JOIN voice_binding USING(client)
      WHERE state='uncertain' AND seq>?
      AND json_extract(route,'$[0]')=? AND json_extract(route,'$[1]')=? AND json_extract(route,'$[2]')=?
      ORDER BY seq LIMIT 32`
      )
      .all(after, session, branch, executor)
      .map(({seq, client, digest, route, verifier, job}) => {
        const [, , , kind, turn] = JSON.parse(route);
        return {
          seq,
          client,
          digest,
          verifier,
          ...(job && {voiceJob: job}),
          address: {session, branch, executor, kind, turn},
        };
      });
  }
  echoState(session, client, verifier) {
    if (!token(client) || typeof verifier !== 'string' || !/^[a-f0-9]{64}$/.test(verifier)) return;
    return this.#db.prepare(`SELECT state FROM delivery JOIN dispatch USING(seq)
      WHERE client=? AND verifier=? AND json_extract(route,'$[0]')=?`).get(client, verifier, session)?.state;
  }
  voiceBinding(session, client) {
    return this.#db
      .prepare(
        "SELECT job,state FROM delivery JOIN voice_binding USING(client) WHERE client=? AND json_extract(route,'$[0]')=?"
      )
      .get(client, session);
  }
  settle(address, client, digest, state, proof) {
    if (!['accepted', 'rejected'].includes(state)) throw Error('Invalid terminal receipt');
    if (typeof proof !== 'string' || !/^[a-f0-9]{64}$/.test(proof)) return false; // Pre-upgrade uncertain rows have no native witness.
    const changed = this.#db
      .prepare(
        "UPDATE delivery SET state=? WHERE route=? AND client=? AND digest=? AND state='uncertain' AND EXISTS (SELECT 1 FROM dispatch WHERE seq=delivery.seq AND verifier=?)"
      )
      .run(state, routeKey(address), client, digest, payloadDigest(proof));
    return changed.changes === 1;
  }
  // A confirmed branch/turn invalidation must never expose an old correction to another turn.
  discardQueued(address) {
    return this.#db
      .prepare("UPDATE delivery SET state='rejected',payload=NULL WHERE route=? AND state='queued'")
      .run(routeKey(address)).changes;
  }
  retainVerified(session, branch, executor, turn, completedTurn) {
    // The failed owner may never have seen the switch. Examine persisted addresses,
    // not just the previous in-memory report. No payload reads and no uncertain → rejected.
    const base = {session, branch, executor};
    const next = routeKey({...base, kind: 'next', turn: null});
    const correction = turn ? routeKey({...base, kind: 'correction', turn}) : next;
    return this.#transaction(db => {
      if (turn === null && completedTurn) {
        const previous = routeKey({...base, kind: 'correction', turn: completedTurn});
        // Never move an issued intent, even if its native receipt has not arrived.
        db.prepare("UPDATE delivery SET route=? WHERE route=? AND state='queued'").run(next, previous);
      }
      return db.prepare(`UPDATE delivery SET state='rejected',payload=NULL WHERE state='queued'
        AND json_extract(route,'$[0]')=? AND route NOT IN (?,?) RETURNING client`).all(session, next, correction);
    });
  }
  rememberCommand(rid, fields) {
    const fingerprint = hash(JSON.stringify(fields));
    const row = this.#db.prepare('SELECT fingerprint FROM catalog_request WHERE rid=?').get(rid);
    if (row) return row.fingerprint === fingerprint ? 'repeat' : 'conflict';
    this.#db.prepare('INSERT INTO catalog_request VALUES(?,?)').run(rid, fingerprint);
    return 'new';
  }
  archived(session) { return !!this.#db.prepare('SELECT 1 FROM archived_window WHERE session=?').get(session); }
  canRestore({session,branch,executor}){return !!this.#db.prepare('SELECT 1 FROM archived_window WHERE session=? AND branch=? AND executor=?').get(session,branch,executor);}
  launchPolicy(session){return this.#db.prepare('SELECT policy FROM archived_launch WHERE session=?').get(session)?.policy;}
  archivePage(after) {
    return this.#db.prepare('SELECT session,title,policy FROM archived_window LEFT JOIN archived_launch USING(session) WHERE session>? ORDER BY session LIMIT 51').all(after);
  }
  archive({session, branch, executor}, title, policy) {
    return this.#transaction(db => {
      if (this.archived(session) || db.prepare("SELECT 1 FROM delivery WHERE state IN ('queued','uncertain') AND json_extract(route,'$[0]')=? LIMIT 1").get(session)) return false;
      db.prepare('INSERT INTO archived_window(session,title,branch,executor) VALUES(?,?,?,?)').run(session,title,branch,executor);
      if(typeof policy==='string' && /^[a-f0-9]{64}$/.test(policy))db.prepare('INSERT INTO archived_launch VALUES(?,?)').run(session,policy);
      db.prepare("UPDATE project SET selected='' WHERE selected=?").run(session);
      return true;
    });
  }
  restoreSelection({session,branch,executor}) {
    return this.#transaction(db => {
      if(!db.prepare('DELETE FROM archived_window WHERE session=? AND branch=? AND executor=?').run(session,branch,executor).changes)return false;
      db.prepare('DELETE FROM archived_launch WHERE session=?').run(session);this.select(session);return true;
    });
  }
  outstanding(session) {
    return this.#db.prepare("SELECT count(*) n FROM delivery WHERE state IN ('queued','uncertain') AND json_extract(route,'$[0]')=?").get(session).n;
  }
  hasOutstanding() {
    return !!this.#db.prepare("SELECT 1 FROM delivery WHERE state IN ('queued','uncertain') LIMIT 1").get();
  }
  ownProject() {
    // The OS releases this file lock even on SIGKILL. No stale PID parsing/unlink race.
    const file = join(this.#dir, 'owner.sqlite');
    const lock = new DatabaseSync(file);
    try {
      chmodSync(file, 0o600);
      lock.exec('BEGIN EXCLUSIVE');
      this.#owner = lock;
    } catch (e) {
      lock.close();
      throw e;
    }
  }
  selected() {
    return this.#db.prepare('SELECT selected FROM project WHERE id=1').get()?.selected ?? null;
  }
  select(session) {
    this.#db.prepare('INSERT OR REPLACE INTO project(id,selected) VALUES(1,?)').run(session);
  }
  close() {
    try {
      this.#db.close();
    } finally {
      this.#owner?.close();
    }
  }
}
