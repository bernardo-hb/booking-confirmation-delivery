import type { LoggerService } from '@nestjs/common';
import type { AppConfig, LogLevel } from '../../config/app-config';
import type { LogWriter } from '../common.tokens';
import { currentRequestId } from './request-context';

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

function stringifyMessage(message: unknown): string {
  if (typeof message === 'string') {
    return message;
  }
  if (message instanceof Error) {
    return message.message;
  }
  try {
    return JSON.stringify(message) ?? String(message);
  } catch {
    return String(message);
  }
}

/**
 * Structured single-line JSON logger. Every line carries a requestId taken from
 * AsyncLocalStorage (or "system" outside a request/worker attempt).
 */
export class JsonLogger implements LoggerService {
  private readonly minWeight: number;

  constructor(
    private readonly config: Pick<AppConfig, 'logLevel'>,
    private readonly writer: LogWriter,
  ) {
    this.minWeight = LEVEL_WEIGHT[config.logLevel];
  }

  debug(message: string, meta?: Record<string, unknown>): void {
    this.write('debug', message, meta);
  }

  info(message: string, meta?: Record<string, unknown>): void {
    this.write('info', message, meta);
  }

  warn(message: string, meta?: Record<string, unknown>): void {
    this.write('warn', message, meta);
  }

  error(message: string, meta?: Record<string, unknown>): void {
    this.write('error', message, meta);
  }

  // Nest LoggerService compatibility
  log(message: unknown, ...optionalParams: unknown[]): void {
    this.write(
      'info',
      stringifyMessage(message),
      this.nestMeta(optionalParams),
    );
  }

  verbose(message: unknown, ...optionalParams: unknown[]): void {
    this.write(
      'debug',
      stringifyMessage(message),
      this.nestMeta(optionalParams),
    );
  }

  fatal(message: unknown, ...optionalParams: unknown[]): void {
    this.write(
      'error',
      stringifyMessage(message),
      this.nestMeta(optionalParams),
    );
  }

  private nestMeta(params: unknown[]): Record<string, unknown> | undefined {
    if (params.length === 0) {
      return undefined;
    }
    const strings = params.filter((p): p is string => typeof p === 'string');
    return strings.length > 0
      ? { context: strings[strings.length - 1] }
      : undefined;
  }

  private write(
    level: LogLevel,
    message: string,
    meta?: Record<string, unknown>,
  ): void {
    if (LEVEL_WEIGHT[level] < this.minWeight) {
      return;
    }
    const requestId = currentRequestId();
    const base = {
      timestamp: new Date().toISOString(),
      level,
      message,
    };
    let line: string;
    try {
      line = JSON.stringify({ ...(meta ?? {}), ...base, requestId });
    } catch {
      line = JSON.stringify({
        ...base,
        requestId,
        logSerializationError: 'metadata could not be serialized',
      });
    }
    this.writer(line);
  }
}

export function defaultLogWriter(line: string): void {
  process.stdout.write(`${line}\n`);
}
