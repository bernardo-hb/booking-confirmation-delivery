import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { json } from 'express';
import { AppModule, type AppModuleOptions } from './app.module';
import type { AppConfig } from './config/app-config';
import { createExpressErrorMiddleware } from './common/errors/express-error.middleware';
import { createRequestContextMiddleware } from './common/http/request-middleware';
import { JsonLogger } from './common/logging/json-logger';

export const JSON_BODY_LIMIT = '16kb';

export function configureSwagger(app: NestExpressApplication): void {
  const swaggerConfig = new DocumentBuilder()
    .setTitle('Booking Confirmation Delivery API')
    .setDescription(
      'Creates bookings with a unique 5-character confirmation code and delivers it out-of-band ' +
        '(never in the POST response) through an in-process guest channel. Retries continue until ' +
        'acknowledged by default; an optional MAX_DELIVERY_ATTEMPTS cap enables terminal DEAD. ' +
        'Core endpoints are open by default. Optional extras: AUTH_ENABLED=true enforces apiKey ' +
        '(X-API-Key on POST /bookings) and bearer (JWT from POST /auth/token on GET /{code}); ' +
        'IDEMPOTENCY_REQUIRED=true makes Idempotency-Key mandatory; RATE_LIMIT_ENABLED=true throttles ' +
        'POST /bookings. POST /deliveries/{deliveryId}/ack and GET /health need no credentials.',
    )
    .setVersion('1.0')
    .addApiKey({ type: 'apiKey', name: 'X-API-Key', in: 'header' }, 'apiKey')
    .addBearerAuth(
      { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
      'bearer',
    )
    .build();

  const document = SwaggerModule.createDocument(app, swaggerConfig);
  SwaggerModule.setup('docs', app, document, {
    swaggerOptions: { persistAuthorization: true },
  });
}

/**
 * Builds and initializes the real application. Shared by main.ts and tests.
 * Body parsing is registered explicitly so the 16 KB limit and body-parser
 * error envelope are under our control.
 */
export async function createMainApp(
  config: AppConfig,
  options: AppModuleOptions = {},
): Promise<NestExpressApplication> {
  const app = await NestFactory.create<NestExpressApplication>(
    AppModule.register(config, options),
    { logger: false, bodyParser: false, abortOnError: false },
  );

  const logger = app.get(JsonLogger);
  app.use(createRequestContextMiddleware(logger));
  app.use(
    json({ limit: JSON_BODY_LIMIT, strict: true, type: 'application/json' }),
  );
  app.use(createExpressErrorMiddleware(logger, config));
  configureSwagger(app);

  try {
    await app.init();
  } catch (error) {
    await app.close().catch(() => undefined);
    throw error;
  }
  return app;
}
