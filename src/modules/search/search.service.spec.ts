import { BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { SearchService } from './search.service';

describe('SearchService', () => {
  const prisma = {
    user: { findMany: jest.fn() },
    plan: { findMany: jest.fn() },
    category: { findMany: jest.fn() },
  };
  const service = new SearchService(prisma as unknown as PrismaService);

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.user.findMany.mockResolvedValue([]);
    prisma.plan.findMany.mockResolvedValue([]);
    prisma.category.findMany.mockResolvedValue([]);
  });

  it('does not expose email search and only returns active plans', async () => {
    await service.search('market');

    expect(prisma.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { nom: { contains: 'market', mode: 'insensitive' } },
        select: { id: true, nom: true, avatarUrl: true },
      }),
    );
    expect(prisma.plan.findMany).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        where: expect.objectContaining({ status: 'ACTIVE' }),
      }),
    );
    expect(prisma.plan.findMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: expect.objectContaining({ status: 'ACTIVE' }),
      }),
    );
  });

  it('rejects excessively long queries before querying the database', async () => {
    await expect(service.search('x'.repeat(101))).rejects.toThrow(BadRequestException);
    expect(prisma.user.findMany).not.toHaveBeenCalled();
  });
});
