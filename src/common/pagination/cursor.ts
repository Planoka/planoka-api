import { BadRequestException } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';

export const INVALID_CURSOR_CODE = 'INVALID_CURSOR';

function getCursorSecret(): string {
  return (
    process.env.CURSOR_SECRET ||
    process.env.JWT_SECRET ||
    'planoka-cursor-dev-secret'
  );
}

export interface BaseCursorPayload {
  k: string; // endpoint kind
  exp?: number; // optional epoch ms expiration
}

export function encodeCursor<T extends BaseCursorPayload>(payload: T): string {
  const data = Buffer.from(JSON.stringify(payload), 'utf8').toString(
    'base64url',
  );
  const sig = createHmac('sha256', getCursorSecret())
    .update(data)
    .digest('base64url')
    .slice(0, 16);
  return `${data}.${sig}`;
}

export function decodeCursor<T extends BaseCursorPayload>(
  cursor: string,
  expectedKind: string,
): T {
  if (!cursor || typeof cursor !== 'string' || cursor.length > 512) {
    throw new BadRequestException({
      code: INVALID_CURSOR_CODE,
      message: 'Curseur de pagination invalide.',
    });
  }
  const dotIdx = cursor.indexOf('.');
  if (dotIdx <= 0 || dotIdx === cursor.length - 1) {
    throw new BadRequestException({
      code: INVALID_CURSOR_CODE,
      message: 'Format de curseur invalide.',
    });
  }
  const data = cursor.slice(0, dotIdx);
  const sig = cursor.slice(dotIdx + 1);
  const expectedSig = createHmac('sha256', getCursorSecret())
    .update(data)
    .digest('base64url')
    .slice(0, 16);

  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new BadRequestException({
      code: INVALID_CURSOR_CODE,
      message: 'Signature de curseur invalide.',
    });
  }

  let parsed: T;
  try {
    parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf8')) as T;
  } catch {
    throw new BadRequestException({
      code: INVALID_CURSOR_CODE,
      message: 'Curseur illisible.',
    });
  }

  if (!parsed || parsed.k !== expectedKind) {
    throw new BadRequestException({
      code: INVALID_CURSOR_CODE,
      message: 'Curseur incompatible avec cet endpoint.',
    });
  }
  if (typeof parsed.exp === 'number' && Date.now() > parsed.exp) {
    throw new BadRequestException({
      code: INVALID_CURSOR_CODE,
      message: 'Curseur expiré.',
    });
  }
  return parsed;
}

export function parseBoundedLimit(
  rawLimit: number | string | undefined,
  defaultLimit: number,
  maxLimit: number,
): number {
  if (rawLimit === undefined || rawLimit === '') return defaultLimit;
  const n = Number(rawLimit);
  if (!Number.isInteger(n) || n < 1 || n > maxLimit) {
    throw new BadRequestException(
      `limit doit être un entier compris entre 1 et ${maxLimit}.`,
    );
  }
  return n;
}

export interface PaginatedResult<T> {
  items: T[];
  nextCursor: string | null;
  hasMore: boolean;
}

export function buildCursorPage<T>(
  rows: T[],
  limit: number,
  makeCursor: (lastItem: T) => BaseCursorPayload,
): PaginatedResult<T> {
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  const nextCursor =
    hasMore && items.length > 0
      ? encodeCursor(makeCursor(items[items.length - 1]))
      : null;
  return { items, nextCursor, hasMore };
}
