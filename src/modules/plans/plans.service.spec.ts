import { BadRequestException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { FeedConfigurationService } from '../feed/feed-config.service';
import { MediaService } from '../media/media.service';
import { PlanCardService } from './plan-card.service';
import { PlansService } from './plans.service';

describe('PlansService', () => {
  const prisma = {
    plan: {
      count: jest.fn(),
      findMany: jest.fn(),
      findUnique: jest.fn(),
    },
    planCard: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    boost: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    favorite: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    userEvent: {
      groupBy: jest.fn().mockResolvedValue([]),
    },
    $queryRaw: jest.fn().mockResolvedValue([]),
    findUserByIdOrClerkId: jest.fn(),
  };
  const redis = { bumpFeedRevision: jest.fn() };
  const configuration = { getConfiguration: jest.fn() };
  const mediaService = {} as unknown as MediaService;
  const planCards = new PlanCardService(prisma as unknown as PrismaService);
  const service = new PlansService(
    prisma as unknown as PrismaService,
    redis as unknown as RedisService,
    configuration as unknown as FeedConfigurationService,
    mediaService,
    planCards,
  );

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.planCard.findMany.mockResolvedValue([]);
    prisma.$queryRaw.mockResolvedValue([]);
  });

  it('only lists active plans and applies bounded pagination', async () => {
    const res = await service.findAll({ limit: 25 });

    expect(prisma.planCard.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {},
        take: 26,
      }),
    );
    expect(res).toEqual({ items: [], nextCursor: null, hasMore: false });
  });

  it('rejects invalid pagination instead of passing it to Prisma', async () => {
    await expect(service.findAll({ cursor: 'invalid-cursor' })).rejects.toThrow(
      BadRequestException,
    );
    await expect(service.findAll({ limit: 101 })).rejects.toThrow(
      BadRequestException,
    );
    expect(prisma.plan.findMany).not.toHaveBeenCalled();
  });

  it('hides non-active plans from visitors', async () => {
    prisma.plan.findUnique.mockResolvedValue({
      id: 'pending-plan',
      status: 'PENDING',
      userId: 'owner-id',
    });

    await expect(service.findOne('pending-plan')).rejects.toThrow(
      NotFoundException,
    );
  });

  it('allows the owner to view their own non-active plan', async () => {
    const plan = {
      id: 'pending-plan',
      status: 'PENDING',
      userId: 'owner-id',
    };
    prisma.plan.findUnique.mockResolvedValue(plan);
    prisma.findUserByIdOrClerkId.mockResolvedValue({
      id: 'owner-id',
      role: 'USER',
    });
    prisma.boost.findMany.mockResolvedValue([]);
    prisma.favorite.findMany.mockResolvedValue([]);

    await expect(
      service.findOne('pending-plan', 'owner-clerk-id'),
    ).resolves.toMatchObject({
      ...plan,
      isBoosted: false,
      isFavorited: false,
    });
  });
});
