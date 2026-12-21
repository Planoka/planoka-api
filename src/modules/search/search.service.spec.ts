import { BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { PlanCardService } from '../plans/plan-card.service';
import { SearchService } from './search.service';

describe('SearchService', () => {
  const prisma = {
    user: { findMany: jest.fn() },
    category: { findMany: jest.fn() },
    $queryRaw: jest.fn(),
  };
  const planCards = new PlanCardService(prisma as unknown as PrismaService);
  const service = new SearchService(
    prisma as unknown as PrismaService,
    planCards,
  );

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.user.findMany.mockResolvedValue([]);
    prisma.category.findMany.mockResolvedValue([]);
    prisma.$queryRaw.mockResolvedValue([]);
  });

  it('does not expose email search and queries PlanCard via raw full-text/trigram', async () => {
    await service.search('market');

    expect(prisma.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { nom: { contains: 'market', mode: 'insensitive' } },
        select: { id: true, nom: true, avatarUrl: true },
      }),
    );
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
  });

  it('rejects excessively long queries before querying the database', async () => {
    await expect(service.search('x'.repeat(101))).rejects.toThrow(
      BadRequestException,
    );
    expect(prisma.user.findMany).not.toHaveBeenCalled();
  });
});
