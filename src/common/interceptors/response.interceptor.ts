import {
  Injectable,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
  Logger,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { createHash } from 'node:crypto';
import { Observable } from 'rxjs';
import { map } from 'rxjs/operators';
import {
  PUBLIC_CACHE_META_KEY,
  type PublicCachePolicy,
} from '../decorators/public-cache.decorator';
import {
  formatServerTimingHeader,
  getTimingStore,
  recordSerializationTiming,
} from '../timing/request-timing';

export interface ApiResponse<T> {
  success: boolean;
  data: T;
  timestamp: string;
}

@Injectable()
export class ResponseInterceptor<T> implements NestInterceptor<
  T,
  ApiResponse<T> | undefined
> {
  private readonly logger = new Logger('PerfTiming');

  constructor(private readonly reflector?: Reflector) {}

  intercept(
    context: ExecutionContext,
    next: CallHandler,
  ): Observable<ApiResponse<T> | undefined> {
    const startNs = process.hrtime.bigint();
    const http = context.switchToHttp();
    const request = http.getRequest<{
      method?: string;
      path?: string;
      originalUrl?: string;
      headers?: Record<string, string | string[] | undefined>;
    }>();
    const response = http.getResponse<{
      setHeader?: (name: string, val: string) => void;
      status?: (code: number) => void;
      statusCode?: number;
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
        const serStartNs = process.hrtime.bigint();
        const envelope: ApiResponse<T> = {
          success: true,
          data,
          timestamp: new Date().toISOString(),
        };

        let result: ApiResponse<T> | undefined = envelope;
        if (typeof response?.setHeader === 'function') {
          if (!hasAuth && isGet && policy && data !== undefined) {
            const hash = createHash('sha1')
              .update(JSON.stringify(data))
              .digest('base64url');
            const etag = `W/"${hash}"`;
            response.setHeader('ETag', etag);

            const ifNoneMatch = request?.headers?.['if-none-match'];
            if (ifNoneMatch === etag && typeof response.status === 'function') {
              response.status(304);
              result = undefined;
            }
          }
          const serMs =
            Number(process.hrtime.bigint() - serStartNs) / 1_000_000;
          recordSerializationTiming(serMs);

          const store = getTimingStore();
          const durationMs =
            Number(process.hrtime.bigint() - (store?.startNs ?? startNs)) /
            1_000_000;
          response.setHeader(
            'Server-Timing',
            formatServerTimingHeader(store, durationMs),
          );

          if (
            store &&
            process.env.PERF_LOGGING !== 'false' &&
            process.env.NODE_ENV !== 'test'
          ) {
            const path =
              request?.path || request?.originalUrl?.split('?')[0] || '';
            const method = request?.method || 'GET';
            const slowest = store.queries
              .slice()
              .sort((a, b) => b.durationMs - a.durationMs)
              .slice(0, 3)
              .map(
                (q) =>
                  `${q.model ?? 'raw'}.${q.action}:${q.durationMs.toFixed(1)}ms`,
              )
              .join(',');
            this.logger.log(
              `${method} ${path} total=${durationMs.toFixed(1)}ms auth=${store.authMs.toFixed(1)}ms redis=${store.redisMs.toFixed(1)}ms(${store.redisCount}) db=${store.prismaMs.toFixed(1)}ms(${store.prismaCount}) rank=${store.rankingMs.toFixed(1)}ms ser=${store.serializationMs.toFixed(1)}ms${slowest ? ` topDb=[${slowest}]` : ''}`,
            );
          }
        }

        return result;
      }),
    );
  }
}
