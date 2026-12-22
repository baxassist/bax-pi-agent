// Staged lifecycle for *verified* native next-task workers. The lease belongs to one
// window. No polling, public registration command, provider-name fallback or replay.
import {offerNativeNext, reconcileNative} from './native-delivery.js';

export function nativePump(
  pi,
  manager,
  worker,
  verifiedRoute,
  isIdle,
  uploadDirectory,
  onError,
  creationEnabled,
  currentView
) {
  let closed = false,
    running = false,
    again = false,
    offered = false,
    completedTurn;
  const session = manager.getSessionId();
  const current = () => !closed && worker.isCurrent() && session === manager.getSessionId();
  async function cycle() {
    const route = {...(await verifiedRoute())}; // Snapshot host fields; never retain a mutable identity object.
    if (route.session !== session || !route.branch || !route.executor) {
      await worker.report({branch: null, executor: null, turn: null});
      return;
    }
    const same = async () => {
      const r = await verifiedRoute();
      return current() && r && ['session', 'branch', 'executor', 'turn'].every((k) => r[k] === route[k]);
    };
    const abilities = await creationEnabled?.();
    if (!(await same())) return;
    const completed = route.turn === null ? completedTurn : undefined;
    completedTurn = undefined;
    await worker.report({...route, ...abilities, completedTurn: completed, view: currentView?.()});
    if (!(await same())) return;
    await reconcileNative(manager, worker, same);
    if (!(await same()) || offered || !isIdle() || route.turn !== null) return;
    const idle = async () => ((await same()) && isIdle() ? route : null);
    // Mark before calling pi: a fast turn may already settle while the asynchronous
    // offer is returning. Only the native settled boundary unlocks another turn.
    offered = true;
    if (!(await offerNativeNext(pi, worker, idle, uploadDirectory))) offered = false;
  }
  async function wake() {
    again = true;
    if (running || !current()) return;
    running = true;
    try {
      while (again && current()) {
        again = false;
        await cycle();
      }
    } catch {
      closed = true;
      worker.close();
      onError?.('native_delivery_uncertain');
    } finally {
      running = false;
    }
  }
  return {
    wake,
    settled(completed) {
      completedTurn = completed;
      offered = false;
      return wake();
    },
    close() {
      closed = true;
      worker.close();
    },
  };
}
