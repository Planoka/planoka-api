import {
  Injectable,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { createHash } from 'node:crypto';
import { Observable, of } from 'rxjs';
import { map } from 'rxjs/operators';
import {
  PUBLIC_CACHE_META_KEY,
  type PublicCachePolicy,
} from '../decorators/public-cache.decorator';

export interface ApiResponse<T> {
  success: boolean;
  data: T;
  timestamp: string;
}

@Injectable()
export class ResponseInterceptor<T>
  implements NestInterceptor<T, ApiResponse<T> | undefined>
{
  constructor(private readonly reflector?: Reflector) {}

  intercept(
    context: ExecutionContext,
    next: CallHandler,
  ): Observable<ApiResponse<T> | undefined> {
    const startNs = process.hrtime.bigint();
    const http = context.switchToHttp();
    const request = http.getRequest<{
      method?: string;
      headers?: Record<string, string | string[] | undefined>;
    }>();
    const response = http.getResponse<{
      setHeader?: (name: string, val: string) => void;
      status?: (code: number) => void;
      end?: () => void;
    }>();

    const hasAuth = Boolean(request?.headers?.authorization);
    const isGet = (request?.method || 'GET').toUpperCase() === 'GET';
    const policy = this.reflector?.getAllAndOverride<PublicCachePolicy>(
      PUBLIC_CACHE_META_KEY,
      [context.getHandler(), context.getClass()],
    );

    if (typeof response?.setHeader === 'function') {
      if (hasAuth || !isGet || !policy) {
        response.setHeader('Cache-Control', 'private, no-store');
      } else {
        response.setHeader(
          'Cache-Control',
          `public, s-maxage=${policy.sMaxAge}, stale-while-revalidate=${policy.staleWhileRevalidate}`,
        );
        response.setHeader('Vary', 'Authorization');
      }
    }

    return next.handle().pipe(
      map((data) => {
        if (typeof response?.setHeader === 'function') {
          const durationMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
          response.setHeader('Server-Timing', `app;dur=${durationMs.toFixed(1)}`);

          if (!hasAuth && isGet && policy && data !== undefined) {
            const hash = createHash('sha1')
              .update(JSON.stringify(data))
              .digest('base64url');
            const etag = `W/"${hash}"`;
            response.setHeader('ETag', etag);

            const ifNoneMatch = request?.headers?.['if-none-match'];
            if (ifNoneMatch === etag && typeof response.status === 'function') {
              response.status(304);
              return undefined;
            }
          }
        }

        return {
          success: true,
          data,
          timestamp: new Date().toISOString(),
        };
      }),
    );
  }
}
