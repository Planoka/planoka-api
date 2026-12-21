import { FeedSource, UserFeedPool } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { FeedFanoutService } from './feed-fanout.service';

describe('FeedFanoutService', () => {
  const prevFlag = process.env.FEED_FANOUT;

  afterEach(() => {
    if (prevFlag === undefined) delete process.env.FEED_FANOUT;
    else process.env.FEED_FANOUT = prevFlag;
  });

  it('is disabled by default and enabled when FEED_FANOUT=true', () => {
    delete process.env.FEED_FANOUT;
    const service = new FeedFanoutService(
      {} as PrismaService,
      {} as RedisService,
    );
    expect(service.isEnabled()).toBe(false);

    process.env.FEED_FANOUT = 'true';
    expect(service.isEnabled()).toBe(true);
  });

  it('reads INTEREST and FOLLOWING from UserFeedItem and merges shared DISCOVERY', async () => {
    process.env.FEED_FANOUT = 'true';
    const prisma = {
      userFeedItem: {
        findMany: jest.fn().mockResolvedValue([
          {
            userId: 'u1',
            planId: 'p-follow',
            pool: UserFeedPool.FOLLOWING,
            score: 10,
          },
          {
            userId: 'u1',
            planId: 'p-interest',
            pool: UserFeedPool.INTEREST,
            score: 8,
          },
        ]),
      },
      planCard: {
        findMany: jest.fn().mockResolvedValue([
          {
            planId: 'p-follow',
            authorId: 'a1',
            city: 'Yaoundé',
            publishedAt: new Date(),
            isFeatured: false,
            boostsCount: 2,
            sharesCount: 0,
            categoryIds: ['c1'],
          },
          {
            planId: 'p-interest',
            authorId: 'a2',
            city: 'Yaoundé',
            publishedAt: new Date(),
            isFeatured: false,
            boostsCount: 1,
            sharesCount: 0,
            categoryIds: ['c1'],
          },
        ]),
      },
    } as unknown as PrismaService;

    const redis = {
      getOrSet: jest.fn().mockResolvedValue([
        {
          planId: 'p-disc',
          authorId: 'a3',
          city: 'Yaoundé',
          publishedAt: new Date(),
          isFeatured: false,
          boostsCount: 5,
          sharesCount: 1,
          categoryIds: ['c2'],
          popularity: 20,
        },
      ]),
    } as unknown as RedisService;

    const service = new FeedFanoutService(prisma, redis);
    const pools = await service.getPoolsForUser(
      {
        id: 'u1',
        ville: 'Yaoundé',
        interests: [{ categorieId: 'c1' }],
        following: [{ followingId: 'a1' }],
      },
      new Set(),
    );

    expect(pools[FeedSource.FOLLOWING]).toHaveLength(1);
    expect(pools[FeedSource.FOLLOWING][0].id).toBe('p-follow');
    expect(pools[FeedSource.INTEREST]).toHaveLength(1);
    expect(pools[FeedSource.INTEREST][0].id).toBe('p-interest');
    expect(pools[FeedSource.DISCOVERY]).toHaveLength(1);
    expect(pools[FeedSource.DISCOVERY][0].id).toBe('p-disc');
  });
});
