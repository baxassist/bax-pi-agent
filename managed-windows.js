import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {dirname, join} from 'node:path';
import {
  fingerprint,
  issueTicket,
  permission,
  windowProfile,
  recordResume,
  resumeTicket,
} from './managed-admission.js';

// The caller may dispose only handles created by this instance. Once released,
// the independent host and child don't depend on the terminal's stdin or pid.
export function startManaged(host, profile, session, nonce, path) {
  const child = spawn(process.execPath, [host], {
    cwd: profile.cwd,
    detached: true,
    stdio: ['pipe', 'ignore', 'ignore', 'ipc'],
  });
  let released = false,
    closed = false;
  const wait = (expected) =>
    new Promise((resolve, reject) => {
      const finish = (ok) => {
        clearTimeout(timer);
        child.off('message', onMessage);
        child.off('error', onClose);
        child.off('exit', onClose);
        child.off('disconnect', onClose);
        if (ok) resolve();
        else reject(Error('Новый pi не подтвердил запуск.'));
      };
      const onMessage = (m) => {
          if (m === expected) finish(true);
        },
        onClose = () => finish(false);
      const timer = setTimeout(onClose, 12000);
      child.on('message', onMessage);
      child.once('error', onClose);
      child.once('exit', onClose);
      child.once('disconnect', onClose);
      if (!child.connected) onClose();
    });
  const stop = () => {
    if (released || closed) return;
    closed = true;
    if (child.connected) child.send('stop', () => {});
  };
  child.on('error', () => {});
  child.stdin.on('error', () => {});
  const ready = wait('ready');
  child.stdin.end(JSON.stringify({profile, session, nonce, path}));
  return {
    ready,
    stop,
    async release() {
      if (closed || released || !child.connected) throw Error('Запуск прерван.');
      const ack = wait('released');
      child.send('release', () => {});
      await ack;
      released = true;
      child.unref();
    },
  };
}
export class ManagedWindows {
  constructor(pi, ctx, entry, root, file, config, gates, route, current, source) {
    Object.assign(this, {pi, ctx, entry, root, file, config, gates, route, current, source});
  }
  async profile() {
    return windowProfile(this.pi, this.ctx, this.entry, this.root, this.gates(), this.config);
  }
  async abilities() {
    try {
      const p = await this.profile();
      if (!this.current()) return {};
      return {
        background: true,
        create: (await permission(dirname(this.file), this.config, p)) ? fingerprint(this.config, p) : false,
      };
    } catch {
      return {};
    }
  }
  async resumeProfile(feed) {
    try {
      return await recordResume(this.root, this.ctx, this.source, this.config, await this.profile(), feed);
    } catch {
      return null;
    }
  }
  async grant(on) {
    if (!this.current()) return false;
    if (!on) this.stop();
    return permission(
      dirname(this.file),
      this.config,
      on ? await this.profile() : null,
      on ? 'enable' : 'disable'
    );
  }
  async prepare(f) {
    if (this.pending || !this.current()) throw Error('Запуск уже занят.');
    const job = {session: f.child, rid: f.rid};
    this.pending = job;
    try {
      const p = await this.profile(),
        executor = await this.route();
      if (
        !executor ||
        executor !== p.executor ||
        !this.current() ||
        !(await permission(dirname(this.file), this.config, p))
      )
        throw Error();
      const launch = f.restore
        ? await resumeTicket(this.root, this.ctx.cwd, f.child, this.config, p)
        : await issueTicket({
            root: this.root,
            cwd: this.ctx.cwd,
            source: this.source,
            session: f.child,
            config: this.config,
            profile: p,
            executor,
            feed: f.feed,
          });
      if (this.pending !== job || !this.current()) throw Error();
      job.signature = fingerprint(this.config, p);
      job.executor = executor;
      job.activate = launch.activate;
      job.process = startManaged(
        join(dirname(this.entry), 'managed-host.js'),
        p,
        f.child,
        launch.nonce,
        launch.path
      );
      await job.process.ready;
      return createHash('sha256').update(launch.nonce).digest('hex');
    } catch {
      if (this.pending === job) this.stop();
      throw Error('Запуск нового pi не подтверждён.');
    }
  }
  async release(f) {
    const job = this.pending;
    if (!job || job.session !== f.child || job.rid !== f.rid || !job.process) throw Error();
    const p = await this.profile();
    if (
      !(await permission(dirname(this.file), this.config, p)) ||
      job.signature !== fingerprint(this.config, p) ||
      job.executor !== (await this.route()) ||
      this.pending !== job ||
      !this.current()
    ) {
      if (this.pending === job) this.stop();
      throw Error();
    }
    try {
      await job.process.release();
      await job.activate();
    } finally {
      if (this.pending === job) this.stop();
    }
  }
  stop() {
    this.pending?.process?.stop();
    this.pending = undefined;
  }
}
