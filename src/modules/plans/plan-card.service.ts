import { Injectable, Logger } from '@nestjs/common';
import {
  MediaProcessingStatus,
  PlanCard,
  PlanCardMediaKind,
  PlanMediaType,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';

export type PrismaTx = Prisma.TransactionClient | PrismaService;

export function computePlanPopularity(params: {
  boostsCount: number;
  favoritesCount: number;
  commentsCount: number;
  sharesCount: number;
  publishedAt: Date;
  now?: Date;
}): number {
  const nowMs = (params.now ?? new Date()).getTime();
  const ageHours = Math.max(
    1,
    (nowMs - params.publishedAt.getTime()) / 3_600_000,
  );
  const engagement =
    params.boostsCount * 4 +
    params.favoritesCount * 5 +
    params.commentsCount * 2 +
    params.sharesCount * 3;
  return Number((engagement / Math.pow(ageHours + 2, 0.8)).toFixed(6));
}

export function buildExcerpt(description: string): string {
  return description.replace(/\s+/g, ' ').trim().slice(0, 140);
}

@Injectable()
export class PlanCardService {
  private readonly logger = new Logger(PlanCardService.name);

  constructor(private readonly prisma: PrismaService) {}

  async upsertFromPlanId(
    tx: PrismaTx,
    planId: string,
    options?: { isNewPlan?: boolean },
  ): Promise<void> {
    const plan = await tx.plan.findUnique({
      where: { id: planId },
      select: {
        id: true,
        userId: true,
        titre: true,
        description: true,
        ville: true,
        latitude: true,
        longitude: true,
        status: true,
        reelFormat: true,
        reelReadyAt: true,
        musicTrackId: true,
        musicTitle: true,
        musicArtist: true,
        musicArtworkUrl: true,
        musicStartSec: true,
        muteVideoAudio: true,
        isFeatured: true,
        showInReels: true,
        boostsCount: true,
        commentsCount: true,
        sharesCount: true,
        createdAt: true,
        user: { select: { nom: true, avatarUrl: true } },
        categories: { select: { id: true, nomFr: true, nomEn: true } },
        media: {
          orderBy: { position: 'asc' },
          select: {
            type: true,
            url: true,
            posterUrl: true,
            streamUrl: true,
            processingStatus: true,
          },
        },
        _count: { select: { favorites: true, comments: true, boosts: true } },
      },
    });

    if (!plan || plan.status !== 'ACTIVE') {
      await tx.planCard.deleteMany({ where: { planId } });
      return;
    }

    const videos = plan.media.filter((m) => m.type === PlanMediaType.VIDEO);
    const photos = plan.media.filter((m) => m.type === PlanMediaType.PHOTO);
    const mediaKind: PlanCardMediaKind =
      videos.length > 0
        ? PlanCardMediaKind.VIDEO
        : photos.length > 0
          ? PlanCardMediaKind.PHOTOS
          : PlanCardMediaKind.NONE;

    const firstVideo = videos[0];
    const firstPhoto = photos[0];
    const photoUrls = photos
      .filter((p) => p.processingStatus === MediaProcessingStatus.READY)
      .map((p) => p.url);
    const videoReady =
      firstVideo &&
      firstVideo.processingStatus !== MediaProcessingStatus.FAILED &&
      Boolean(firstVideo.streamUrl || firstVideo.url);
    if (
      mediaKind === PlanCardMediaKind.VIDEO &&
      firstVideo?.processingStatus === MediaProcessingStatus.FAILED
    ) {
      await tx.planCard.deleteMany({ where: { planId } });
      return;
    }
    const videoUrl = videoReady ? firstVideo.streamUrl || firstVideo.url : null;
    const posterUrl = firstVideo?.posterUrl ?? firstPhoto?.url ?? null;
    const coverUrl = firstPhoto?.url ?? firstVideo?.posterUrl ?? null;

    const boostsCount = Math.max(plan.boostsCount, plan._count.boosts);
    const favoritesCount = plan._count.favorites;
    const commentsCount = Math.max(plan.commentsCount, plan._count.comments);
    const sharesCount = plan.sharesCount;
    const viewsCount =
      !options?.isNewPlan && tx.userEvent?.count
        ? await tx.userEvent.count({
            where: { planId: plan.id, eventType: 'VIEW' },
          })
        : 0;
    const categoryIds = plan.categories.map((c) => c.id);
    const excerpt = buildExcerpt(plan.description);
    const popularity = computePlanPopularity({
      boostsCount,
      favoritesCount,
      commentsCount,
      sharesCount,
      publishedAt: plan.createdAt,
    });

    await tx.planCard.upsert({
      where: { planId: plan.id },
      create: {
        planId: plan.id,
        authorId: plan.userId,
        authorName: plan.user.nom,
        authorUsername: null,
        authorAvatar: plan.user.avatarUrl,
        title: plan.titre,
        excerpt,
        city: plan.ville,
        latitude: plan.latitude ?? null,
        longitude: plan.longitude ?? null,
        categoryIds,
        mediaKind,
        coverUrl,
        photoUrls,
        posterUrl,
        videoUrl,
        mediaCount: plan.media.length,
        reelFormat: plan.reelFormat,
        reelReadyAt: plan.reelReadyAt,
        musicTrackId: plan.musicTrackId,
        musicTitle: plan.musicTitle,
        musicArtist: plan.musicArtist,
        musicArtworkUrl: plan.musicArtworkUrl,
        musicStartSec: plan.musicStartSec ?? 0,
        muteVideoAudio: plan.muteVideoAudio ?? false,
        isFeatured: plan.isFeatured,
        showInReels: plan.showInReels,
        boostsCount,
        favoritesCount,
        commentsCount,
        sharesCount,
        viewsCount,
        popularity,
        publishedAt: plan.createdAt,
      },
      update: {
        authorId: plan.userId,
        authorName: plan.user.nom,
        authorAvatar: plan.user.avatarUrl,
        title: plan.titre,
        excerpt,
        city: plan.ville,
        latitude: plan.latitude ?? null,
        longitude: plan.longitude ?? null,
        categoryIds,
        mediaKind,
        coverUrl,
        photoUrls,
        posterUrl,
        videoUrl,
        mediaCount: plan.media.length,
        reelFormat: plan.reelFormat,
        reelReadyAt: plan.reelReadyAt,
        musicTrackId: plan.musicTrackId,
        musicTitle: plan.musicTitle,
        musicArtist: plan.musicArtist,
        musicArtworkUrl: plan.musicArtworkUrl,
        musicStartSec: plan.musicStartSec ?? 0,
        muteVideoAudio: plan.muteVideoAudio ?? false,
        isFeatured: plan.isFeatured,
        showInReels: plan.showInReels,
        boostsCount,
        favoritesCount,
        commentsCount,
        sharesCount,
        viewsCount,
        popularity,
        publishedAt: plan.createdAt,
      },
    });

    const catText = plan.categories
      .map((c) => `${c.nomFr} ${c.nomEn}`)
      .join(' ');
    const searchText = `${plan.titre} ${plan.ville} ${plan.description} ${plan.user.nom} ${catText}`;
    await tx.$executeRaw`
      UPDATE plan_cards
      SET search_vector = to_tsvector('french', unaccent(${searchText}))
      WHERE plan_id = ${plan.id}
    `;
  }

  async deleteByPlanId(tx: PrismaTx, planId: string): Promise<void> {
    await tx.planCard.deleteMany({ where: { planId } });
  }

  async deleteByAuthorId(tx: PrismaTx, authorId: string): Promise<void> {
    await tx.planCard.deleteMany({ where: { authorId } });
  }

  async adjustCounters(
    tx: PrismaTx,
    planId: string,
    deltas: {
      boosts?: number;
      favorites?: number;
      comments?: number;
      shares?: number;
      views?: number;
    },
  ): Promise<void> {
    const data: Prisma.PlanCardUpdateManyMutationInput = {};
    if (deltas.boosts) data.boostsCount = { increment: deltas.boosts };
    if (deltas.favorites) data.favoritesCount = { increment: deltas.favorites };
    if (deltas.comments) data.commentsCount = { increment: deltas.comments };
    if (deltas.shares) data.sharesCount = { increment: deltas.shares };
    if (deltas.views) data.viewsCount = { increment: deltas.views };
    if (Object.keys(data).length === 0) return;

    await tx.planCard.updateMany({
      where: { planId },
      data,
    });
  }

  async syncAuthorChange(
    userId: string,
    authorName: string,
    authorAvatar: string | null,
  ): Promise<void> {
    await this.prisma.planCard.updateMany({
      where: { authorId: userId },
      data: { authorName, authorAvatar },
    });
    await this.prisma.$executeRaw`
      UPDATE plan_cards pc
      SET search_vector = to_tsvector(
        'french',
        unaccent(coalesce(pc.title, '') || ' ' || coalesce(pc.city, '') || ' ' || coalesce(p.description, '') || ' ' || coalesce(${authorName}, ''))
      )
      FROM plans p
      WHERE pc.plan_id = p.id AND pc.author_id = ${userId}
    `;
  }

  async refreshPopularity(): Promise<{ updated: number }> {
    const updated = await this.prisma.$executeRaw`
      UPDATE plan_cards
      SET popularity = ROUND(
        (
          (boosts_count * 4 + favorites_count * 5 + comments_count * 2 + shares_count * 3)::numeric
          / POWER(GREATEST(EXTRACT(EPOCH FROM (NOW() - published_at)) / 3600.0, 1.0) + 2.0, 0.8)::numeric
        ),
        6
      )::double precision
    `;
    return { updated: Number(updated) };
  }

  async reconcileAll(batchSize = 200): Promise<{
    totalActive: number;
    upserted: number;
    deleted: number;
    mismatches: number;
  }> {
    const activeIds = await this.prisma.plan.findMany({
      where: { status: 'ACTIVE' },
      select: { id: true },
    });
    const activeSet = new Set(activeIds.map((p) => p.id));

    const existingCards = await this.prisma.planCard.findMany({
      select: { planId: true },
    });
    const orphanIds = existingCards
      .map((c) => c.planId)
      .filter((id) => !activeSet.has(id));

    let deleted = 0;
    if (orphanIds.length > 0) {
      const res = await this.prisma.planCard.deleteMany({
        where: { planId: { in: orphanIds } },
      });
      deleted = res.count;
    }

    let upserted = 0;
    const existingSet = new Set(existingCards.map((c) => c.planId));
    let missingCount = 0;
    for (let i = 0; i < activeIds.length; i += batchSize) {
      const batch = activeIds.slice(i, i + batchSize);
      for (const { id } of batch) {
        if (!existingSet.has(id)) missingCount += 1;
        await this.upsertFromPlanId(this.prisma, id);
        upserted += 1;
      }
    }

    const mismatches = deleted + missingCount;
    if (mismatches > 0) {
      this.logger.warn(
        `PlanCard reconciliation fixed ${mismatches} mismatches (missing=${missingCount}, orphansDeleted=${deleted})`,
      );
    }
    return {
      totalActive: activeIds.length,
      upserted,
      deleted,
      mismatches,
    };
  }

  /**
   * Fetches boosted/favorited state for a viewer across a list of plan IDs
   * in ONE query using = ANY($2::text[]).
   */
  async getViewerStateMap(
    viewerId: string | undefined,
    planIds: string[],
  ): Promise<Map<string, { isBoosted: boolean; isFavorited: boolean }>> {
    const result = new Map<
      string,
      { isBoosted: boolean; isFavorited: boolean }
    >();
    if (!viewerId || planIds.length === 0) return result;

    const rows = await this.prisma.$queryRaw<
      Array<{ plan_id: string; is_boosted: boolean; is_favorited: boolean }>
    >`
      SELECT
        plan_id,
        bool_or(src = 'b') AS is_boosted,
        bool_or(src = 'f') AS is_favorited
      FROM (
        SELECT plan_id, 'b' AS src
        FROM boosts
        WHERE user_id = ${viewerId} AND plan_id = ANY(${planIds}::text[])
        UNION ALL
        SELECT plan_id, 'f' AS src
        FROM favorites
        WHERE user_id = ${viewerId} AND plan_id = ANY(${planIds}::text[])
      ) s
      GROUP BY plan_id
    `;

    for (const row of rows) {
      result.set(row.plan_id, {
        isBoosted: Boolean(row.is_boosted),
        isFavorited: Boolean(row.is_favorited),
      });
    }
    return result;
  }

  mapCardToResponse(
    card: PlanCard,
    viewerState?: { isBoosted: boolean; isFavorited: boolean },
  ) {
    const media =
      card.mediaKind === PlanCardMediaKind.VIDEO
        ? [
            {
              type: 'VIDEO',
              position: 0,
              url: card.videoUrl ?? card.posterUrl ?? '',
              posterUrl: card.posterUrl,
              streamUrl: card.videoUrl,
              processingStatus: card.videoUrl ? 'READY' : 'PROCESSING',
            },
          ]
        : card.photoUrls && card.photoUrls.length > 0
          ? card.photoUrls.map((url, idx) => ({
              type: 'PHOTO',
              position: idx,
              url,
              posterUrl: idx === 0 ? card.posterUrl : null,
              streamUrl: null,
              processingStatus: 'READY',
            }))
          : card.coverUrl
            ? [
                {
                  type: 'PHOTO',
                  position: 0,
                  url: card.coverUrl,
                  posterUrl: card.posterUrl,
                  streamUrl: null,
                  processingStatus: 'READY',
                },
              ]
            : [];

    return {
      id: card.planId,
      planId: card.planId,
      userId: card.authorId,
      authorId: card.authorId,
      titre: card.title,
      title: card.title,
      description: card.excerpt,
      excerpt: card.excerpt,
      ville: card.city,
      city: card.city,
      latitude: card.latitude,
      longitude: card.longitude,
      categoryIds: card.categoryIds,
      mediaKind: card.mediaKind,
      coverUrl: card.coverUrl,
      photoUrls: card.photoUrls,
      images: card.photoUrls,
      posterUrl: card.posterUrl,
      videoUrl: card.videoUrl,
      video_url: card.videoUrl,
      mediaCount: card.mediaCount,
      reelFormat: card.reelFormat,
      reelReadyAt: card.reelReadyAt,
      musicTrackId: card.musicTrackId ?? null,
      musicTitle: card.musicTitle ?? null,
      musicArtist: card.musicArtist ?? null,
      musicArtworkUrl: card.musicArtworkUrl ?? null,
      musicStartSec: card.musicStartSec ?? 0,
      muteVideoAudio: Boolean(card.muteVideoAudio),
      music: card.musicTrackId
        ? {
            trackId: card.musicTrackId,
            title: card.musicTitle ?? '',
            artist: card.musicArtist ?? '',
            artworkUrl: card.musicArtworkUrl ?? null,
            startSec: card.musicStartSec ?? 0,
            muteVideoAudio: Boolean(card.muteVideoAudio),
          }
        : null,
      isFeatured: card.isFeatured,
      showInReels: card.showInReels,
      boostsCount: card.boostsCount,
      favoritesCount: card.favoritesCount,
      commentsCount: card.commentsCount,
      sharesCount: card.sharesCount,
      viewsCount: card.viewsCount,
      popularity: card.popularity,
      createdAt: card.publishedAt,
      publishedAt: card.publishedAt,
      user: {
        id: card.authorId,
        nom: card.authorName,
        username: card.authorUsername,
        avatarUrl: card.authorAvatar,
      },
      media,
      _count: {
        boosts: card.boostsCount,
        favorites: card.favoritesCount,
        comments: card.commentsCount,
      },
      ...(viewerState
        ? {
            isBoosted: viewerState.isBoosted,
            isFavorited: viewerState.isFavorited,
          }
        : {}),
    };
  }
}
