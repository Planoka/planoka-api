import {
  PlanCardService,
  buildExcerpt,
  computePlanPopularity,
} from './plan-card.service';
import {
  MediaProcessingStatus,
  PlanCardMediaKind,
  PlanMediaType,
  ReelFormat,
} from '@prisma/client';

describe('PlanCardService', () => {
  it('truncates excerpt to 140 characters collapsing whitespace', () => {
    const longDesc = '  Bonjour   tout le monde!  ' + 'a'.repeat(200);
    const excerpt = buildExcerpt(longDesc);
    expect(excerpt.length).toBe(140);
    expect(excerpt.startsWith('Bonjour tout le monde!')).toBe(true);
  });

  it('computes positive popularity with engagement weights and age decay', () => {
    const now = new Date('2026-12-21T00:00:00.000Z');
    const recent = computePlanPopularity({
      boostsCount: 5,
      favoritesCount: 2,
      commentsCount: 3,
      sharesCount: 1,
      publishedAt: new Date('2026-12-20T23:00:00.000Z'),
      now,
    });
    const older = computePlanPopularity({
      boostsCount: 5,
      favoritesCount: 2,
      commentsCount: 3,
      sharesCount: 1,
      publishedAt: new Date('2026-12-10T00:00:00.000Z'),
      now,
    });
    expect(recent).toBeGreaterThan(older);
    expect(older).toBeGreaterThan(0);
  });

  it('upserts ACTIVE plan with ready MP4 videoUrl and deletes non-ACTIVE plans', async () => {
    const upsert = jest.fn().mockResolvedValue({});
    const deleteMany = jest.fn().mockResolvedValue({ count: 1 });
    const executeRaw = jest.fn().mockResolvedValue(1);
    const findUnique = jest
      .fn()
      .mockResolvedValueOnce({
        id: 'plan-1',
        userId: 'user-1',
        titre: 'Super Spot',
        description: 'Un endroit magnifique',
        ville: 'Yaoundé',
        status: 'ACTIVE',
        reelFormat: ReelFormat.VIDEO,
        reelReadyAt: new Date('2026-12-20T12:00:00Z'),
        isFeatured: false,
        showInReels: true,
        boostsCount: 3,
        commentsCount: 1,
        sharesCount: 2,
        createdAt: new Date('2026-12-20T10:00:00Z'),
        user: { nom: 'Alice', avatarUrl: 'https://cdn/a.jpg' },
        categories: [{ id: 'cat-1', nomFr: 'Resto', nomEn: 'Food' }],
        media: [
          {
            type: PlanMediaType.VIDEO,
            url: 'https://cdn/raw.mp4',
            posterUrl: 'https://cdn/poster.jpg',
            streamUrl: 'https://cdn/480p.mp4',
            processingStatus: MediaProcessingStatus.READY,
          },
        ],
        _count: { favorites: 4, comments: 1, boosts: 3 },
      })
      .mockResolvedValueOnce({
        id: 'plan-2',
        status: 'REJECTED',
      });

    const prisma = {
      plan: { findUnique },
      planCard: { upsert, deleteMany },
      $executeRaw: executeRaw,
    } as never;

    const service = new PlanCardService(prisma);
    await service.upsertFromPlanId(prisma, 'plan-1');

    expect(upsert).toHaveBeenCalledTimes(1);
    const upsertArg = upsert.mock.calls[0][0];
    expect(upsertArg.create.mediaKind).toBe(PlanCardMediaKind.VIDEO);
    expect(upsertArg.create.videoUrl).toBe('https://cdn/480p.mp4');
    expect(upsertArg.create.posterUrl).toBe('https://cdn/poster.jpg');
    expect(executeRaw).toHaveBeenCalledTimes(1);

    await service.upsertFromPlanId(prisma, 'plan-2');
    expect(deleteMany).toHaveBeenCalledWith({ where: { planId: 'plan-2' } });
  });

  it('adjusts counters atomically via updateMany', async () => {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const prisma = { planCard: { updateMany } } as never;
    const service = new PlanCardService(prisma);

    await service.adjustCounters(prisma, 'plan-1', {
      boosts: 1,
      favorites: -1,
    });
    expect(updateMany).toHaveBeenCalledWith({
      where: { planId: 'plan-1' },
      data: {
        boostsCount: { increment: 1 },
        favoritesCount: { increment: -1 },
      },
    });
  });
});
