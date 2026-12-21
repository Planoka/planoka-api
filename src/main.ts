import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { ValidationPipe } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { HttpExceptionFilter } from './common/filters/http-exception.filter';
import { ResponseInterceptor } from './common/interceptors/response.interceptor';

const LOCAL_ORIGINS = [
  'http://localhost:3000',
  'http://localhost:3001',
  'http://localhost:3002',
  'http://localhost:3003',
  'http://localhost:3004',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:3001',
  'http://127.0.0.1:3002',
  'http://127.0.0.1:3003',
  'http://127.0.0.1:3004',
];

function isAllowedLocalOrigin(origin: string): boolean {
  return LOCAL_ORIGINS.includes(origin);
}

async function bootstrap() {
  const isProduction = process.env.NODE_ENV === 'production';
  const jwtSecret = process.env.JWT_SECRET;
  const configuredOrigins = (
    process.env.CORS_ORIGINS ?? (isProduction ? '' : LOCAL_ORIGINS.join(','))
  )
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

  if (isProduction && (!jwtSecret || jwtSecret.length < 32)) {
    throw new Error(
      'JWT_SECRET must be configured with at least 32 characters in production.',
    );
  }
  if (isProduction && configuredOrigins.length === 0) {
    throw new Error(
      'CORS_ORIGINS must contain the allowed frontend origins in production.',
    );
  }
  if (
    isProduction &&
    configuredOrigins.some((origin) => {
      if (isAllowedLocalOrigin(origin)) return false;
      try {
        const parsed = new URL(origin);
        return (
          origin === '*' ||
          parsed.protocol !== 'https:' ||
          parsed.origin !== origin
        );
      } catch {
        return true;
      }
    })
  ) {
    throw new Error(
      'CORS_ORIGINS must contain exact HTTPS origins (or allowed localhost:3000-3004 origins) in production.',
    );
  }

  const allowedOrigins = Array.from(
    new Set([...configuredOrigins, ...LOCAL_ORIGINS]),
  );

  // rawBody: true est obligatoire pour vérifier la signature du webhook Clerk (Svix)
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    rawBody: true,
  });
  app.set('trust proxy', 1);
  app.useBodyParser('json', { limit: '1mb' });
  app.useBodyParser('urlencoded', { limit: '1mb', extended: true });

  // Sécurité HTTP
  app.use(helmet());
  app.enableCors({
    origin: allowedOrigins,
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

  // Préfixe global : tous les endpoints commencent par /api
  app.setGlobalPrefix('api');

  // Validation des DTOs
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  // Filtre d'exceptions global — réponses d'erreur structurées
  app.useGlobalFilters(new HttpExceptionFilter());

  // Intercepteur global — enveloppe les réponses dans { success, data, timestamp }
  app.useGlobalInterceptors(new ResponseInterceptor(app.get(Reflector)));

  // ─── Swagger / OpenAPI (dev-only lazy import) ──────────────────
  if (!isProduction) {
    const { DocumentBuilder, SwaggerModule } = await import('@nestjs/swagger');
    const config = new DocumentBuilder()
      .setTitle('Planoka API')
      .setDescription(
        'API RESTful de la plateforme Planoka — gestion de plans, interactions sociales, feed recommandé et administration.',
      )
      .setVersion('1.0')
      .addBearerAuth(
        { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
        'Clerk JWT',
      )
      .addTag('auth', 'Authentification & webhooks Clerk')
      .addTag('users', 'Profils utilisateurs')
      .addTag('plans', 'Plans / événements')
      .addTag('feed', 'Feed recommandé')
      .addTag('reels', 'Feed Reels et événements de visionnage')
      .addTag('interactions', 'Boosts & favoris')
      .addTag('comments', 'Commentaires')
      .addTag('categories', 'Catégories')
      .addTag('media', 'Upload fichiers (Cloudinary)')
      .addTag('events', 'Tracking comportemental')
      .addTag('reports', 'Signalements')
      .addTag('notifications', 'Notifications')
      .addTag('admin', 'Administration (ADMIN only)')
      .build();

    const document = SwaggerModule.createDocument(app, config);
    SwaggerModule.setup('docs', app, document);
  }
  // ──────────────────────────────────────────────────────────────

  const port = process.env.PORT ?? 3000;
  await app.listen(port);
  console.log(`🚀 Planoka API running on http://localhost:${port}/api`);
  if (!isProduction) {
    console.log(`📚 Swagger docs at   http://localhost:${port}/docs`);
  }
}
bootstrap();
