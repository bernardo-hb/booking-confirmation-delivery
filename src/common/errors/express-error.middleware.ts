import type { ErrorRequestHandler } from 'express';
import type { AppConfig } from '../../config/app-config';
import type { JsonLogger } from '../logging/json-logger';
import { sendErrorResponse } from './error-response';

/**
 * Error middleware placed directly after express.json(). Body-parser errors
 * (malformed JSON, payload too large) never reach Nest's exception filter, so
 * this surface renders them with the same envelope and logging.
 */
export function createExpressErrorMiddleware(
  logger: JsonLogger,
  config: Pick<AppConfig, 'nodeEnv'>,
): ErrorRequestHandler {
  return (error: unknown, req, res, _next) => {
    void _next; // Express detects error middleware by its 4-argument arity.
    sendErrorResponse(error, req, res, logger, config);
  };
}
