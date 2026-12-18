import {
  Injectable,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import type { Request } from 'express';
import { AppError } from '../common/errors/app-error';
import { AuthService } from './auth.service';

@Injectable()
export class ApiKeyGuard implements CanActivate {
  constructor(private readonly authService: AuthService) {}

  canActivate(context: ExecutionContext): boolean {
    if (!this.authService.isAuthEnabled()) {
      return true;
    }
    const request = context.switchToHttp().getRequest<Request>();
    const presented = request.header('x-api-key');
    if (!presented) {
      throw new AppError('AUTH_MISSING', 'X-API-Key header is required');
    }
    if (!this.authService.isValidApiKey(presented)) {
      throw new AppError('AUTH_INVALID_API_KEY', 'API key is invalid');
    }
    return true;
  }
}

@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(private readonly authService: AuthService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (!this.authService.isAuthEnabled()) {
      return true;
    }
    const request = context.switchToHttp().getRequest<Request>();
    const header = request.header('authorization');
    if (!header) {
      throw new AppError(
        'AUTH_MISSING',
        'Authorization: Bearer <token> header is required',
      );
    }
    const [scheme, ...rest] = header.trim().split(/\s+/);
    const token = rest.join('');
    if (!scheme || scheme.toLowerCase() !== 'bearer' || !token) {
      throw new AppError(
        'AUTH_MISSING',
        'Authorization: Bearer <token> header is required',
      );
    }
    try {
      await this.authService.assertValidAccessToken(token);
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }
      throw new AppError(
        'AUTH_TOKEN_INVALID',
        'Access token is invalid',
        undefined,
        {
          cause: error,
        },
      );
    }
    return true;
  }
}
