import {
  Injectable,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { map } from 'rxjs/operators';

export interface ApiResponse<T> {
  success: boolean;
  data: T;
  timestamp: string;
}

/**
 * Intercepteur global : enveloppe toutes les réponses réussies dans :
 * { success: true, data: <payload>, timestamp: "..." }
 */
@Injectable()
export class ResponseInterceptor<T>
  implements NestInterceptor<T, ApiResponse<T>>
{
  intercept(
    context: ExecutionContext,
    next: CallHandler,
  ): Observable<ApiResponse<T>> {
    const http = context.switchToHttp();
    const request = http.getRequest<{ headers?: { authorization?: string } }>();
    const response = http.getResponse<{ setHeader?: (name: string, val: string) => void }>();
    if (request?.headers?.authorization && typeof response?.setHeader === 'function') {
      response.setHeader('Cache-Control', 'private, no-store');
    }
    return next.handle().pipe(
      map((data) => ({
        success: true,
        data,
        timestamp: new Date().toISOString(),
      })),
    );
  }
}
