import { AsyncLocalStorage } from 'node:async_hooks';
export const requestContext = new AsyncLocalStorage();
export function context() {
  const value = requestContext.getStore();
  if (!value) throw Error('Sites request context is missing');
  return value;
}
