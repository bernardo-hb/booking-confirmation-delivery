import { randomUUID } from 'node:crypto';
import type { Request, RequestHandler, Response } from 'express';
import type { JsonLogger } from '../logging/json-logger';
import { requestContext } from '../logging/request-context';

export const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{8,64}$/;

export interface RequestWithContext extends Request {
  requestId?: string;
}

export function describeRoute(req: Request): string {
  const candidate = req as unknown as {
    route?: { path?: string };
    baseUrl?: string;
  };
  const routePath = candidate.route?.path;
  if (typeof routePath === 'string' && routePath.length > 0) {
    return `${candidate.baseUrl ?? ''}${routePath}`;
  }
  return 'unmatched';
}

/**
 * Assigns/reuses a request ID, returns it as X-Request-Id, runs the request in
 * AsyncLocalStorage, and logs one completion line per response.
 */
export function createRequestContextMiddleware(
  logger: JsonLogger,
): RequestHandler {
  return (req: Request, res: Response, next) => {
    const incoming = req.header('x-request-id');
    const requestId =
      incoming && REQUEST_ID_PATTERN.test(incoming)
        ? incoming
        : `req_${randomUUID()}`;

    (req as RequestWithContext).requestId = requestId;
    res.setHeader('X-Request-Id', requestId);
    const startedAt = process.hrtime.bigint();

    requestContext.run({ requestId }, () => {
      res.on('finish', () => {
        const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
        logger.info('http.request.completed', {
          event: 'http.request.completed',
          method: req.method,
          route: describeRoute(req),
          statusCode: res.statusCode,
          durationMs: Math.round(durationMs * 100) / 100,
        });
      });
      next();
    });
  };
}
