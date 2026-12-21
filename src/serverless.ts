import { ValidationPipe } from '@nestjs/common';
import { NestFactory, Reflector } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import helmet from 'helmet';
import type { Express, Request, Response } from 'express';
import { AppModule } from './app.module';
import { HttpExceptionFilter } from './common/filters/http-exception.filter';
import { ResponseInterceptor } from './common/interceptors/response.interceptor';

const globalForServerless = globalThis as unknown as {
  __planokaExpress?: Promise<Express>;
};

async function createServerlessExpress(): Promise<Express> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    rawBody: true,
    logger: ['error', 'warn'],
  });
  app.set('trust proxy', 1);
  app.useBodyParser('json', { limit: '1mb' });
  app.useBodyParser('urlencoded', { limit: '1mb', extended: true });
  app.use(helmet());

  const configuredOrigins = (process.env.CORS_ORIGINS ?? '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  app.enableCors({
    origin: configuredOrigins.length > 0 ? configuredOrigins : true,
    credentials: true,
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-Requested-With',
      'X-Feed-Session-Id',
    ],
    exposedHeaders: ['X-Feed-Session-Id', 'Server-Timing'],
  });

  app.setGlobalPrefix('api');
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  app.useGlobalFilters(new HttpExceptionFilter());
  app.useGlobalInterceptors(new ResponseInterceptor(app.get(Reflector)));
  await app.init();
  return app.getHttpAdapter().getInstance() as Express;
}

export async function getServerlessHandler(): Promise<Express> {
  if (!globalForServerless.__planokaExpress) {
    globalForServerless.__planokaExpress = createServerlessExpress();
  }
  return globalForServerless.__planokaExpress;
}

export default async function handler(req: Request, res: Response) {
  const expressApp = await getServerlessHandler();
  return expressApp(req, res);
}
