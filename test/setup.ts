import { expect } from '@jest/globals';

const unhandledErrors: unknown[] = [];

process.on('unhandledRejection', (reason: unknown) => {
  unhandledErrors.push(reason);
});
process.on('uncaughtException', (error: unknown) => {
  unhandledErrors.push(error);
});

export function getUnhandledErrors(): unknown[] {
  return [...unhandledErrors];
}

beforeEach(() => {
  unhandledErrors.length = 0;
});

afterEach(async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(unhandledErrors).toEqual([]);
});
