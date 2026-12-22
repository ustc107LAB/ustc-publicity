import { AsyncLocalStorage } from 'node:async_hooks';

const requests = new AsyncLocalStorage();
export function withNativeContext(context, operation) {
  return requests.run(context, operation);
}
export function nativeContext() {
  const value = requests.getStore();
  if (!value) throw Error('No active platform workspace');
  return value;
}
