import { api } from './api.js';
import { S } from './state.js';

const activeLoads = new Set();

export function cancelPageLoads() {
  for (const cancel of activeLoads) cancel();
}

// A page belongs to an account, route, list instance and cursor. All must still
// match when it arrives, including when transport cancellation is too late.
export function createPageLoader({
  items,
  cursor,
  path,
  apply,
  render,
  identity = (item) => item.id,
}) {
  let current = null;
  const cancel = () => {
    current?.controller.abort();
    current = null;
    activeLoads.delete(cancel);
  };
  async function load(button) {
    if (!cursor()) return;
    const snapshot = {
      owner: S.me,
      generation: S.routeGeneration,
      hash: S.currentHash,
      items: items(),
      path: path(cursor()),
    };
    if (current?.path === snapshot.path) return;
    cancel();
    const request = { path: snapshot.path, controller: new AbortController() };
    current = request;
    activeLoads.add(cancel);
    if (button) button.disabled = true;
    try {
      const page = await api(request.path, 'GET', undefined, { signal: request.controller.signal });
      if (
        current !== request ||
        request.controller.signal.aborted ||
        S.me !== snapshot.owner ||
        S.routeGeneration !== snapshot.generation ||
        S.currentHash !== snapshot.hash ||
        items() !== snapshot.items ||
        path(cursor()) !== snapshot.path
      )
        return;
      const seen = new Set(snapshot.items.map(identity));
      for (const item of page.items) {
        if (seen.has(identity(item))) continue;
        seen.add(identity(item));
        snapshot.items.push(item);
      }
      apply(page);
      render();
    } catch (error) {
      if (
        error.name !== 'AbortError' &&
        current === request &&
        S.me === snapshot.owner &&
        S.routeGeneration === snapshot.generation
      )
        throw error;
    } finally {
      if (current === request) cancel();
      if (button?.isConnected) button.disabled = false;
    }
  }
  return { load, cancel };
}
