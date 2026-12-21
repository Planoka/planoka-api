import { BadRequestException } from '@nestjs/common';
import {
  buildCursorPage,
  decodeCursor,
  encodeCursor,
  INVALID_CURSOR_CODE,
} from './cursor';

describe('Cursor Pagination Utility', () => {
  it('encodes and decodes a valid cursor', () => {
    const token = encodeCursor({
      k: 'plans',
      dt: '2026-12-21T00:00:00Z',
      id: 'p1',
    });
    const decoded = decodeCursor<{ k: 'plans'; dt: string; id: string }>(
      token,
      'plans',
    );
    expect(decoded.id).toBe('p1');
    expect(decoded.dt).toBe('2026-12-21T00:00:00Z');
  });

  it('rejects tampered, malformed, wrong-kind, and expired cursors with 400 INVALID_CURSOR', () => {
    const valid = encodeCursor({
      k: 'plans',
      dt: '2026-12-21T00:00:00Z',
      id: 'p1',
    });
    const tampered = valid.slice(0, -1) + (valid.endsWith('a') ? 'b' : 'a');

    for (const bad of ['', 'not-a-cursor', tampered]) {
      try {
        decodeCursor(bad, 'plans');
        fail('Expected BadRequestException');
      } catch (err) {
        expect(err).toBeInstanceOf(BadRequestException);
        expect((err as BadRequestException).getResponse()).toMatchObject({
          code: INVALID_CURSOR_CODE,
        });
      }
    }

    expect(() => decodeCursor(valid, 'comments')).toThrow(BadRequestException);

    const expired = encodeCursor({
      k: 'plans',
      exp: Date.now() - 1000,
    });
    expect(() => decodeCursor(expired, 'plans')).toThrow(BadRequestException);
  });

  it('computes hasMore and nextCursor from limit+1 rows', () => {
    const rows = [
      { id: '1', dt: '2026-12-21T03:00:00Z' },
      { id: '2', dt: '2026-12-21T02:00:00Z' },
      { id: '3', dt: '2026-12-21T01:00:00Z' },
    ];
    const page1 = buildCursorPage(rows, 2, (r) => ({
      k: 'plans',
      id: r.id,
      dt: r.dt,
    }));
    expect(page1.items).toHaveLength(2);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBeTruthy();

    const page2 = buildCursorPage(rows.slice(2), 2, (r) => ({
      k: 'plans',
      id: r.id,
      dt: r.dt,
    }));
    expect(page2.items).toHaveLength(1);
    expect(page2.hasMore).toBe(false);
    expect(page2.nextCursor).toBeNull();
  });
});
