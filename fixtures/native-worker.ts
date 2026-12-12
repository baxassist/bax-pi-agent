// Loopback fixture only: the account is supplied by the test, not attested by pi.
// This entry is never listed in the package manifest and accepts no production config.
import {readFile} from 'node:fs/promises';
import manifest from '../package.json' with {type:'json'};
import {join} from 'node:path';
import {connectWorker} from '../owner-worker.js';
import {offerNativeNext, reconcileNative} from '../native-delivery.js';
import {nativePump} from '../native-pump.js';
import {page} from '../conversation.js';
export default function (pi) {
  let worker, executor, pump;
  pi.registerCommand('fixture-window', {
    handler: async (arg, ctx) => {
      const directory = ctx.cwd,
        session = ctx.sessionManager.getSessionId();
      const report = () => ({session, executor, branch: 'test-root', turn: null});
      const idle = () => (worker?.isCurrent() && ctx.isIdle() && executor ? report() : null);
      if (arg.startsWith('bind ')) {
        if (!worker?.isCurrent()) {
          const config = JSON.parse(await readFile(join(directory, 'test-owner.json'), 'utf8'));
          if (!config.url.startsWith('ws://127.0.0.1:')) throw Error('fixture relay only');
          worker = await connectWorker(
            directory,
            config,
            {session, version: manifest.version},
            () => {
              ctx.ui.notify('fixture:wake', 'info');
              void pump?.wake();
            },
            (f) =>
              page(
                ctx.sessionManager.getBranch(),
                f.type === 'history' ? f.before : 0,
                Number.isSafeInteger(f.limit) ? Math.max(1, Math.min(100, f.limit)) : 50,
                session
              )
          );
        }
        executor = arg.slice(5);
        await worker.report(report());
        ctx.ui.notify('fixture:bound', 'info');
      } else if (arg === 'auto') {
        pump = nativePump(
          pi,
          ctx.sessionManager,
          worker,
          report,
          () => ctx.isIdle(),
          join(directory, 'test-uploads'),
          (code) => ctx.ui.notify(code, 'error')
        );
        await pump.wake();
        ctx.ui.notify('fixture:auto', 'info');
      } else if (arg === 'pull') {
        const offered = await offerNativeNext(pi, worker, idle, join(directory, 'test-uploads'));
        ctx.ui.notify(`fixture:offered:${offered}`, 'info');
      } else if (arg === 'recover') {
        const receipts = await reconcileNative(ctx.sessionManager, worker, worker.isCurrent);
        ctx.ui.notify(`fixture:recovered:${receipts}`, 'info');
      }
    },
  });
  pi.on('agent_settled', () => {
    void pump?.settled();
  });
  pi.on('session_shutdown', () => {
    if (pump) pump.close();
    else worker?.close();
  });
}
