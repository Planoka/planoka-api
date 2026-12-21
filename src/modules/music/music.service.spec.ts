import { BadRequestException } from '@nestjs/common';
import type { PrismaService } from '../../prisma/prisma.service';
import type { RedisService } from '../../redis/redis.service';
import { MusicService } from './music.service';

describe('MusicService', () => {
  const planFindMany = jest.fn();
  const planUpdate = jest.fn();
  const planCardUpdateMany = jest.fn();
  const prisma = {
    plan: {
      findMany: planFindMany,
      update: planUpdate,
    },
    planCard: {
      updateMany: planCardUpdateMany,
    },
    $transaction: jest.fn(async (cb: (tx: typeof prisma) => Promise<unknown>) =>
      cb(prisma),
    ),
  };

  const getOrSet = jest.fn(
    (_k: string, _ttl: number, fn: () => Promise<unknown>) => fn(),
  );
  const redis = {
    getOrSet,
    get: jest.fn().mockResolvedValue(null),
    set: jest.fn().mockResolvedValue(undefined),
    bumpFeedRevision: jest.fn().mockResolvedValue(1),
  };

  const service = new MusicService(
    prisma as PrismaService,
    redis as unknown as RedisService,
  );

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('rejects invalid trackId in resolveStreamUrl', async () => {
    await expect(service.resolveStreamUrl('../evil')).rejects.toThrow(
      BadRequestException,
    );
  });

  it('assigns trending Audius tracks to eligible reels missing music', async () => {
    jest.spyOn(service, 'getTrending').mockResolvedValue({
      items: [
        {
          id: 'trk-1',
          title: 'Afro Vibes',
          artist: 'DJ Douala',
          durationSec: 180,
          genre: 'Afrobeats',
          mood: null,
          artworkUrl: 'https://audius.co/art.jpg',
          license: 'CC-BY',
          streamUrl: '/api/music/stream/trk-1',
        },
      ],
    });
    planFindMany.mockResolvedValue([
      { id: 'plan-photo-1', reelFormat: 'PHOTOS' },
      { id: 'plan-photo-2', reelFormat: 'PHOTOS' },
    ]);

    const res = await service.assignMusicToEligibleReels({ limit: 50 });

    expect(res).toEqual({ scanned: 2, updated: 2 });
    expect(planUpdate).toHaveBeenCalledTimes(2);
    expect(planCardUpdateMany).toHaveBeenCalledTimes(2);
    expect(redis.bumpFeedRevision).toHaveBeenCalledTimes(1);
  });
});
