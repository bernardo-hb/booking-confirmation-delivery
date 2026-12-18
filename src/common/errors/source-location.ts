import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppError } from './app-error';

export interface SourceLocation {
  file: string;
  line: number;
}

/**
 * Derives the raising source frame from an error's stack.
 * For wrapped INTERNAL_ERROR AppErrors the original cause is preferred.
 */
export function deriveSourceLocation(
  error: unknown,
): SourceLocation | undefined {
  let target: unknown = error;
  if (
    error instanceof AppError &&
    error.code === 'INTERNAL_ERROR' &&
    error.cause instanceof Error
  ) {
    target = error.cause;
  }
  const stack = target instanceof Error ? target.stack : undefined;
  if (!stack) {
    return undefined;
  }
  const cwd = process.cwd();
  for (const rawLine of stack.split('\n').slice(1)) {
    const line = rawLine.trim();
    if (!line.startsWith('at ')) {
      continue;
    }
    const match = line.match(/\(?((?:file:\/\/)?[^()\s]+):(\d+):(\d+)\)?$/);
    if (!match) {
      continue;
    }
    let file = match[1];
    if (file.startsWith('file://')) {
      try {
        file = fileURLToPath(file);
      } catch {
        continue;
      }
    }
    if (
      file.startsWith('node:') ||
      file === '<anonymous>' ||
      file === 'native'
    ) {
      continue;
    }
    const relative = path.relative(cwd, file).replace(/\\/g, '/');
    if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) {
      file = relative;
    }
    return { file, line: Number(match[2]) };
  }
  return undefined;
}
