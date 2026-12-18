import {
  Catch,
  Inject,
  type ArgumentsHost,
  type ExceptionFilter,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import type { AppConfig } from '../../config/app-config';
import { APP_CONFIG } from '../common.tokens';
import { JsonLogger } from '../logging/json-logger';
import { sendErrorResponse } from './error-response';

/**
 * Catches exceptions raised by Nest controllers, guards, and services and
 * renders the standard error envelope via the shared error responder.
 */
@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  constructor(
    private readonly logger: JsonLogger,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const request = http.getRequest<Request>();
    const response = http.getResponse<Response>();
    sendErrorResponse(exception, request, response, this.logger, this.config);
  }
}
