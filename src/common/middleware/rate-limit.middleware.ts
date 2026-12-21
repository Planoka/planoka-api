import {
  Injectable,
  NestMiddleware,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { RedisService } from '../../redis/redis.service';

@Injectable()
export class RateLimitMiddleware implements NestMiddleware {
  constructor(private readonly redis: RedisService) {}

  private resolveRule(
    req: Request,
  ): { bucket: string; max: number; windowSec: number } | null {
    const path = req.path || req.originalUrl || '';
    const method = req.method.toUpperCase();

    if (path.includes('/webhooks/')) return null;

    if (path.includes('/admin/login') && method === 'POST') {
      return { bucket: 'login', max: 10, windowSec: 60 };
    }
    if (path.includes('/upload')) {
      return { bucket: 'upload', max: 30, windowSec: 60 };
    }
    if (path.includes('/report') && method === 'POST') {
      return { bucket: 'reports', max: 20, windowSec: 60 };
    }
    if (path.includes('/comments') && method === 'POST') {
      return { bucket: 'comments', max: 30, windowSec: 60 };
    }
    if (path.includes('/search') && method === 'GET') {
      return { bucket: 'search', max: 60, windowSec: 60 };
    }
    if (
      (path.includes('/events') || path.includes('/reels/events')) &&
      method === 'POST'
    ) {
      return { bucket: 'events', max: 120, windowSec: 60 };
    }
    if (['POST', 'PATCH', 'PUT', 'DELETE'].includes(method)) {
      return { bucket: 'writes', max: 60, windowSec: 60 };
    }
    return null;
  }

  async use(req: Request, _res: Response, next: NextFunction) {
    const rule = this.resolveRule(req);
    if (!rule) {
      next();
      return;
    }

    const ip = req.ip || 'unknown';
    const key = `ratelimit:${rule.bucket}:${ip}`;
    const count = await this.redis.incrementWithTtl(key, rule.windowSec);

    if (count !== null && count > rule.max) {
      throw new HttpException(
        'Trop de requêtes. Veuillez patienter avant de réessayer.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    next();
  }
}
