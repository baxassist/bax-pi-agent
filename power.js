import {spawn} from 'node:child_process';

// One guard per authenticated connection owner. -i does not keep the display on;
// -w releases the assertion even if the host dies without running shutdown hooks.
export class PowerGuard {
  constructor(platform = process.platform, changed = () => {}) {
    this.supported = platform === 'darwin';
    this.changed = changed;
    this.tail = Promise.resolve();
    this.closed = false;
    this.child = undefined;
    this.error = '';
  }
  status() {
    const active = !!this.child && this.child.exitCode === null && this.child.signalCode === null;
    return {enabled: active, active, supported: this.supported, error: this.error};
  }
  set(enabled) {
    const op = this.tail.then(async () => {
      if (typeof enabled !== 'boolean')
        return {...this.status(), error: 'Нужен переключатель true или false.'};
      if (!this.supported) return {...this.status(), error: 'Защита от автосна доступна только на macOS.'};
      if (this.closed && enabled) return {...this.status(), error: 'Привязка разговора закрыта.'};
      this.error = '';
      if (!enabled) {
        const child = this.child;
        if (child) {
          this.child = undefined;
          child.kill();
          await this.exited;
        }
      } else if (!this.child) {
        const child = spawn('/usr/bin/caffeinate', ['-i', '-w', String(process.pid)], {stdio: 'ignore'});
        this.child = child;
        this.exited = new Promise((done) =>
          child.once('close', () => {
            if (this.child === child) {
              this.child = undefined;
              this.error = 'Защита от автосна завершилась.';
              if (!this.closed) this.changed();
            }
            done();
          })
        );
        await new Promise((resolve) => {
          child.once('spawn', resolve);
          child.once('error', () => {
            this.error = 'Не удалось включить защиту от автосна.';
            this.child = undefined;
            resolve();
          });
        });
      }
      return this.status();
    });
    this.tail = op.catch(() => {});
    return op;
  }
  close() {
    this.closed = true;
    return this.set(false);
  }
}
