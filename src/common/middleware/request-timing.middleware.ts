import { Injectable, NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { runWithRequestTiming } from '../timing/request-timing';

@Injectable()
export class RequestTimingMiddleware implements NestMiddleware {
  use(_req: Request, _res: Response, next: NextFunction) {
    runWithRequestTiming(() => next());
  }
}
