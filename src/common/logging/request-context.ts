import { AsyncLocalStorage } from 'node:async_hooks';

export interface RequestContextStore {
  requestId: string;
}

export const requestContext = new AsyncLocalStorage<RequestContextStore>();

export const SYSTEM_REQUEST_ID = 'system';

export function currentRequestId(fallback: string = SYSTEM_REQUEST_ID): string {
  return requestContext.getStore()?.requestId ?? fallback;
}

export function runWithRequestId<T>(requestId: string, fn: () => T): T {
  return requestContext.run({ requestId }, fn);
}
