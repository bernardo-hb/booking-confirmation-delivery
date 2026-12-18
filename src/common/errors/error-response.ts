import { randomUUID } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import type { Request, Response } from 'express';
import type { AppConfig, NodeEnv } from '../../config/app-config';
import {
  describeRoute,
  type RequestWithContext,
} from '../http/request-middleware';
import type { JsonLogger } from '../logging/json-logger';
import { runWithRequestId } from '../logging/request-context';
import { AppError, ERROR_DEFINITIONS, type ErrorCode } from './app-error';
import { deriveSourceLocation } from './source-location';

export interface ErrorEnvelope {
  error: {
    code: ErrorCode;
    message: string;
    requestId: string;
    file?: string;
    line?: number;
    details?: unknown;
  };
}

export interface ErrorResult {
  status: number;
  body: ErrorEnvelope;
}

interface BodyParserLikeError {
  type?: string;
  status?: number;
  statusCode?: number;
}

function asBodyParserError(error: unknown): BodyParserLikeError | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  const candidate = error as BodyParserLikeError;
  // body-parser errors always carry a string `type` (e.g. entity.parse.failed,
  // entity.too.large). HttpException also has a numeric `status`, so do not
  // classify by status alone.
  if (typeof candidate.type === 'string') {
    return candidate;
  }
  return undefined;
}

function errorMessage(error: unknown): string | undefined {
  if (error instanceof Error) {
    return error.message;
  }
  return undefined;
}

export function buildErrorResult(
  error: unknown,
  requestId: string,
  nodeEnv: NodeEnv,
): ErrorResult {
  let code: ErrorCode = 'INTERNAL_ERROR';
  let message: string | undefined;
  let details: unknown;
  let sourceError: unknown = error;

  if (error instanceof AppError) {
    code = error.code;
    message = error.message;
    details = error.details;
    if (code === 'INTERNAL_ERROR' && error.cause instanceof Error) {
      sourceError = error.cause;
    }
  } else {
    const parserError = asBodyParserError(error);
    if (parserError) {
      const status = parserError.status ?? parserError.statusCode;
      if (parserError.type === 'entity.too.large' || status === 413) {
        code = 'PAYLOAD_TOO_LARGE';
      } else if (
        parserError.type === 'entity.parse.failed' ||
        (error instanceof SyntaxError && status === 400)
      ) {
        code = 'INVALID_JSON';
      } else if (status === 400) {
        code = 'VALIDATION_ERROR';
      }
    } else if (error instanceof HttpException) {
      const status = error.getStatus();
      if (status === 404) {
        code = 'ROUTE_NOT_FOUND';
      } else if (status === 429) {
        code = 'RATE_LIMITED';
      } else if (status === 413) {
        code = 'PAYLOAD_TOO_LARGE';
      } else if (status === 400) {
        code = 'VALIDATION_ERROR';
        message = 'Bad request';
      }
    }
  }

  if (code === 'INTERNAL_ERROR') {
    message = ERROR_DEFINITIONS.INTERNAL_ERROR.message;
    details = undefined;
  }

  const definition = ERROR_DEFINITIONS[code];
  const finalMessage = message ?? definition.message;
  const source =
    nodeEnv !== 'production' ? deriveSourceLocation(sourceError) : undefined;

  return {
    status: definition.status,
    body: {
      error: {
        code,
        message: finalMessage,
        ...(details !== undefined ? { details } : {}),
        ...(source ? { file: source.file, line: source.line } : {}),
        requestId,
      },
    },
  };
}

export function sendErrorResponse(
  error: unknown,
  req: Request,
  res: Response,
  logger: JsonLogger,
  config: Pick<AppConfig, 'nodeEnv'>,
): void {
  if (res.writableEnded) {
    return;
  }
  const requestId =
    (req as RequestWithContext).requestId ?? `req_${randomUUID()}`;
  (req as RequestWithContext).requestId = requestId;
  if (!res.headersSent) {
    res.setHeader('X-Request-Id', requestId);
  }

  const result = buildErrorResult(error, requestId, config.nodeEnv);
  const envelope = result.body.error;
  const stack = error instanceof Error ? error.stack : undefined;

  runWithRequestId(requestId, () => {
    const meta = {
      event: 'http.error',
      code: envelope.code,
      status: result.status,
      method: req.method,
      route: describeRoute(req),
      ...(envelope.file ? { file: envelope.file, line: envelope.line } : {}),
      ...(error instanceof AppError && error.cause instanceof Error
        ? { cause: errorMessage(error.cause) }
        : {}),
    };
    if (result.status >= 500) {
      logger.error('http.error', { ...meta, ...(stack ? { stack } : {}) });
    } else {
      logger.warn('http.error', meta);
    }

    if (res.headersSent) {
      res.end();
      return;
    }
    res.status(result.status).json(result.body);
  });
}
