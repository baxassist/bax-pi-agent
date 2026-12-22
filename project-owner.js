// Transport-independent lifetime: neither the currently selected window nor the first worker
// owns the queue. Only the local worker may attest its executor/branch/turn and accept a task.
// Relay and IPC adapters must authenticate their endpoints before invoking these methods.
import {CoordinatorQueue} from './coordinator-queue.js';

export class ProjectOwner {
  #queue;
  #workers = new Map();
  #selected = null;
  #updating = null;
  constructor(directory, registration) {
    this.#queue = new CoordinatorQueue(directory, registration);
    try {
      this.#queue.ownProject();
      this.#selected = this.#queue.selected();
    } catch (e) {
      this.#queue.close();
      throw e;
    }
  }
  attach(session) {
    if (
      this.#updating ||
      typeof session !== 'string' ||
      !session.length ||
      session.length > 512 ||
      this.#workers.has(session)
    )
      throw Error('Session is already attached or invalid');
    const lease = {session, route: null, voiceClaims: new Set()};
    this.#workers.set(session, lease);
    // Do not silently select a different conversation when one window is closed.
    if (this.#selected === null) this.#select(session);
    return lease;
  }
  #verify(lease) {
    if (!lease || this.#workers.get(lease.session) !== lease) throw Error('Stale worker');
  }
  detach(lease) {
    this.#verify(lease);
    if (this.#updating === lease) this.#updating = null;
    this.#workers.delete(lease.session);
  }
  list() {
    return {selected: this.#selected, live: [...this.#workers.keys()]};
  }
  rememberCommand(rid, fields) { return this.#queue.rememberCommand(rid, fields); }
  archived(session) { return this.#queue.archived(session); }
  archivePage(after) { return this.#queue.archivePage(after); }
  canRestore(lease){this.#verify(lease);return !!lease.route && this.#queue.canRestore(lease.route);}
  launchPolicy(session){return this.#queue.launchPolicy(session);}
  archive(expected, lease, title, policy) {
    this.#verify(lease);
    if (this.#updating || this.#selected !== expected || !lease.route || lease.turn || !this.#queue.archive(lease.route,title,policy)) return false;
    this.#selected = this.#queue.selected();
    return true;
  }
  select(expected, session, restore=false) {
    if (this.#selected !== expected || !this.#workers.has(session) || this.archived(session)!==restore) return false;
    if(restore){const route=this.#workers.get(session).route;if(!route || !this.#queue.restoreSelection(route))return false;this.#selected=session;}
    else this.#select(session);
    return true;
  }
  #select(session) {
    this.#queue.select(session);
    this.#selected = session;
  }
  // executor is an opaque local account/provider/model identity, NOT a provider token or a
  // model name. Null means identities cannot be compared: never make an old payload runnable.
  outstanding(lease) {
    this.#verify(lease);
    return this.#queue.outstanding(lease.session);
  }
  report(lease, {branch, executor, turn, completedTurn}) {
    this.#verify(lease);
    const completed = turn === null && lease.turn && lease.turn === completedTurn &&
      lease.route?.branch === branch && lease.route?.executor === executor ? lease.turn : undefined;
    lease.route = null;
    if (turn !== null && (typeof turn !== 'string' || !turn.trim() || turn.length > 512))
      throw Error('Invalid active turn');
    let rejected = [];
    if (executor && branch) {
      rejected = this.#queue.retainVerified(lease.session, branch, executor, turn, completed);
      lease.route = {session: lease.session, branch, executor};
    }
    lease.turn = turn;
    return rejected;
  }
  update(lease, begin) {
    this.#verify(lease);
    if (!begin) {
      if (this.#updating === lease) this.#updating = null;
      return true;
    }
    if (this.#workers.size !== 1 || lease.turn || this.#queue.hasOutstanding()) return false;
    this.#updating = lease;
    return true;
  }
  enqueue(session, kind, payload) {
    if (this.#updating) return 'updating';
    if (session !== this.#selected) return 'stale_selection';
    const lease = this.#workers.get(session);
    if (!lease?.route) return 'unverified_worker';
    if (kind === 'correction' && !lease.turn) return 'no_current_turn';
    return this.#queue.enqueue(
      {...lease.route, kind, turn: kind === 'correction' ? lease.turn : null},
      payload,
      lease.turn
    );
  }
  // The actual worker pulls only at a safe pi boundary. A foreground switch does not
  // suspend B or give B the right to pull A's mail. Never redirect a failed transfer.
  claim(lease, kind) {
    this.#verify(lease);
    if (this.archived(lease.session) || !lease.route || (kind === 'correction' ? !lease.turn : lease.turn)) return null;
    const address = {...lease.route, kind, turn: lease.turn};
    const mail = this.#queue.take(address);
    if (mail?.voiceJob) lease.voiceClaims.add(mail.client);
    return mail && {...mail, address};
  }
  queuedText(lease) {
    this.#verify(lease);
    return lease.route && lease.session === this.#selected ? this.#queue.queuedText(lease.route) : [];
  }
  unconfirmed(lease, after) {
    this.#verify(lease);
    if (!lease.route) throw Error('Unverified worker');
    return this.#queue.unconfirmed(lease.route, after);
  }
  settle(lease, {address, client, digest, proof}, outcome) {
    this.#verify(lease);
    if (
      !lease.route ||
      address.session !== lease.session ||
      address.executor !== lease.route.executor ||
      address.branch !== lease.route.branch
    )
      return false;
    const ok = this.#queue.settle(address, client, digest, outcome, proof);
    if (ok) lease.voiceClaims.delete(client);
    return ok;
  }
  echo(lease, fields) {
    this.#verify(lease);
    if (!Object.hasOwn(fields, 'queueWitness')) return fields;
    const {queueWitness, rid: _ignored, ...row} = fields;
    if (row.kind !== 'user' || !queueWitness) return row;
    const {client, verifier} = queueWitness;
    const state = this.#queue.echoState(lease.session, client, verifier);
    // While pi has only the in-memory message, keep the client's pending row.
    if (state === 'uncertain') return null;
    return state === 'accepted' ? {...row, rid: client} : row;
  }
  voiceBinding(session, client) {
    return this.#queue.voiceBinding(session, client);
  }
  close() {
    this.#workers.clear();
    this.#queue.close();
  }
}
