import { ConfigService } from '@nestjs/config';
import { RedisService } from './redis.service';

describe('RedisService admin database queue', () => {
  let service: RedisService;
  let locked: boolean;

  beforeEach(() => {
    locked = false;
    service = new RedisService({} as ConfigService);
    const client = {
      set: jest.fn(() => {
        if (locked) return Promise.resolve(null);
        locked = true;
        return Promise.resolve('OK');
      }),
      eval: jest.fn(() => {
        locked = false;
        return Promise.resolve(1);
      }),
    };
    Object.defineProperty(service, 'client', { value: client });
  });

  it('runs concurrent operations one at a time', async () => {
    const order: string[] = [];
    const first = service.runAdminDatabaseQueue(async () => {
      order.push('first:start');
      await new Promise((resolve) => setTimeout(resolve, 50));
      order.push('first:end');
    });
    const second = service.runAdminDatabaseQueue(() => {
      order.push('second');
      return Promise.resolve();
    });

    await Promise.all([first, second]);

    expect(order).toEqual(['first:start', 'first:end', 'second']);
  });

  it('fails explicitly when Redis is not configured', async () => {
    const unavailableService = new RedisService({} as ConfigService);

    await expect(
      unavailableService.runAdminDatabaseQueue(() =>
        Promise.resolve(undefined),
      ),
    ).rejects.toMatchObject({ status: 503 });
  });
});
