import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Request, Response } from 'express';

/**
 * Filtre global qui intercepte toutes les exceptions et les formate
 * en une réponse JSON cohérente :
 * { statusCode, message, error, path, timestamp }
 */
@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let message: string | string[] = 'Une erreur interne est survenue';
    let error = 'Internal Server Error';

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const res = exception.getResponse();
      if (typeof res === 'string') {
        message = res;
      } else if (typeof res === 'object' && res !== null) {
        const resObj = res as Record<string, any>;
        message = resObj.message ?? message;
        error = resObj.error ?? error;
      }
      error = exception.name ?? error;
    } else if (exception instanceof Error) {
      this.logger.error(
        `[${status}] ${request.method} ${request.url}: ${exception.message}`,
      );
    }

    const isProduction = process.env.NODE_ENV === 'production';
    const safeMessage =
      isProduction && status >= 500
        ? 'Une erreur interne est survenue'
        : message;
    const safeError =
      isProduction && status >= 500 ? 'Internal Server Error' : error;

    response.status(status).json({
      statusCode: status,
      error: safeError,
      message: safeMessage,
      path: request.url,
      timestamp: new Date().toISOString(),
    });
  }
}
