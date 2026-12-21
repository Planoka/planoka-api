import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  Optional,
} from '@nestjs/common';
import {
  LocationSource,
  MediaProcessingStatus,
  PlanMediaType,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { CreatePlanDto } from './dto/create-plan.dto';
import { UpdatePlanDto } from './dto/update-plan.dto';
import { assertExclusiveMedia, computeReelFormat } from './reel-format';
import { FeedConfigurationService } from '../feed/feed-config.service';
import { FeedFanoutService } from '../feed/feed-fanout.service';
import { MediaService } from '../media/media.service';
import { PlanCardService } from './plan-card.service';
import { runInBackground } from '../../common/serverless/background';
import {
  BaseCursorPayload,
  buildCursorPage,
  decodeCursor,
  parseBoundedLimit,
} from '../../common/pagination/cursor';

interface PlansListCursor extends BaseCursorPayload {
  k: 'plans';
  dt: string;
  id: string;
}

@Injectable()
export class PlansService {
  constructor(
    private prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly configuration: FeedConfigurationService,
    private readonly mediaService: MediaService,
    private readonly planCards: PlanCardService,
    @Optional() private readonly fanout?: FeedFanoutService,
  ) {}

  private normalizeMedia(media: CreatePlanDto['media'] = []) {
    const inputs = media ?? [];
    assertExclusiveMedia(
      inputs.map((item) => ({
        type: item.type,
        processingStatus:
          item.type === PlanMediaType.PHOTO
            ? MediaProcessingStatus.READY
            : MediaProcessingStatus.PROCESSING,
        durationMs: item.durationMs,
      })),
    );

    const sorted = [...inputs].sort((a, b) => a.position - b.position);
    if (sorted.some((item, index) => item.position !== index)) {
      throw new BadRequestException(
        'Les positions des médias doivent être uniques et commencer à zéro.',
      );
    }

    return sorted.map((item) => ({
      ...item,
      processingStatus:
        item.type === PlanMediaType.PHOTO
          ? MediaProcessingStatus.READY
          : MediaProcessingStatus.PROCESSING,
    }));
  }

  private cityCoordinates(ville: string): { lat: number; lng: number } | null {
    const cities: Record<string, { lat: number; lng: number }> = {
      yaounde: { lat: 3.848, lng: 11.5021 },
      douala: { lat: 4.0511, lng: 9.7679 },
      buea: { lat: 4.156, lng: 9.2413 },
      kribi: { lat: 2.9355, lng: 9.9079 },
      limbe: { lat: 4.0205, lng: 9.1932 },
      bafoussam: { lat: 5.4781, lng: 10.4174 },
      garoua: { lat: 9.3014, lng: 13.3977 },
      bertoua: { lat: 4.5773, lng: 13.6846 },
    };
    const key = ville
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();
    return cities[key] ?? null;
  }

  private async attachViewerState<T extends { id: string }>(
    plans: T[],
    viewerClerkId?: string,
    knownViewerId?: string,
  ): Promise<
    Array<
      T & { isBoosted?: boolean; isFavorited?: boolean; viewsCount: number }
    >
  > {
    if (plans.length === 0) return [];
    const planIds = plans.map((plan) => plan.id);

    const resolvedViewerId =
      knownViewerId ??
      (viewerClerkId
        ? (await this.prisma.findUserByIdOrClerkId(viewerClerkId))?.id
        : undefined);

    if (!resolvedViewerId) {
      const viewRows = await this.prisma.userEvent.groupBy({
        by: ['planId'],
        where: { planId: { in: planIds }, eventType: 'VIEW' },
        _count: { id: true },
      });
      const viewsByPlan = new Map(
        viewRows.map((row) => [row.planId, row._count.id]),
      );
      return plans.map((plan) => ({
        ...plan,
        viewsCount: viewsByPlan.get(plan.id) ?? 0,
      }));
    }

    const [viewRows, boosts, favorites] = await Promise.all([
      this.prisma.userEvent.groupBy({
        by: ['planId'],
        where: { planId: { in: planIds }, eventType: 'VIEW' },
        _count: { id: true },
      }),
      this.prisma.boost.findMany({
        where: { userId: resolvedViewerId, planId: { in: planIds } },
        select: { planId: true },
      }),
      this.prisma.favorite.findMany({
        where: { userId: resolvedViewerId, planId: { in: planIds } },
        select: { planId: true },
      }),
    ]);

    const viewsByPlan = new Map(
      viewRows.map((row) => [row.planId, row._count.id]),
    );
    const boostedSet = new Set(boosts.map((b) => b.planId));
    const favoritedSet = new Set(favorites.map((f) => f.planId));

    return plans.map((plan) => ({
      ...plan,
      viewsCount: viewsByPlan.get(plan.id) ?? 0,
      isBoosted: boostedSet.has(plan.id),
      isFavorited: favoritedSet.has(plan.id),
    }));
  }

  async findAll(query: {
    cursor?: string;
    limit?: number;
    categoryId?: string;
    ville?: string;
    userId?: string;
    favoritedBy?: string;
    boostedBy?: string;
    search?: string;
    viewerClerkId?: string;
  }) {
    const limit = parseBoundedLimit(query.limit, 24, 50);
    const decoded = query.cursor
      ? decodeCursor<PlansListCursor>(query.cursor, 'plans')
      : null;
    if (query.search && query.search.length > 100) {
      throw new BadRequestException(
        'La recherche ne peut pas dépasser 100 caractères.',
      );
    }
    if (query.ville && query.ville.length > 80) {
      throw new BadRequestException(
        'La ville ne peut pas dépasser 80 caractères.',
      );
    }

    let viewerId: string | undefined;
    let isViewingOwnPlans = false;
    if (query.viewerClerkId) {
      const viewer = await this.prisma.findUserByIdOrClerkId(
        query.viewerClerkId,
      );
      viewerId = viewer?.id;
      isViewingOwnPlans = Boolean(
        query.userId && viewer && viewer.id === query.userId,
      );
    }

    // Fast path on PlanCard (no joins, keyset cursor pagination)
    if (
      !isViewingOwnPlans &&
      !query.favoritedBy &&
      !query.boostedBy &&
      !query.search
    ) {
      const cardWhere: Prisma.PlanCardWhereInput = {};
      if (query.userId) cardWhere.authorId = query.userId;
      if (query.ville)
        cardWhere.city = { contains: query.ville, mode: 'insensitive' };
      if (query.categoryId) {
        const cat = await this.prisma.category.findFirst({
          where: { OR: [{ id: query.categoryId }, { slug: query.categoryId }] },
          select: { id: true },
        });
        if (!cat) {
          return { items: [], nextCursor: null, hasMore: false };
        }
        cardWhere.categoryIds = { has: cat.id };
      }
      if (decoded) {
        const cursorDate = new Date(decoded.dt);
        cardWhere.OR = [
          { publishedAt: { lt: cursorDate } },
          { publishedAt: cursorDate, planId: { lt: decoded.id } },
        ];
      }
      const rows = await this.prisma.planCard.findMany({
        where: cardWhere,
        orderBy: [{ publishedAt: 'desc' }, { planId: 'desc' }],
        take: limit + 1,
      });
      const page = buildCursorPage(rows, limit, (last) => ({
        k: 'plans',
        dt: new Date(last.publishedAt).toISOString(),
        id: last.planId,
      }));
      const viewerStateMap = await this.planCards.getViewerStateMap(
        viewerId,
        page.items.map((c) => c.planId),
      );
      return {
        items: page.items.map((card) =>
          this.planCards.mapCardToResponse(
            card,
            viewerId
              ? (viewerStateMap.get(card.planId) ?? {
                  isBoosted: false,
                  isFavorited: false,
                })
              : undefined,
          ),
        ),
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
      };
    }

    const where: Prisma.PlanWhereInput = isViewingOwnPlans
      ? { status: { in: ['ACTIVE', 'PENDING', 'REJECTED'] } }
      : { status: 'ACTIVE' };

    if (query.categoryId) {
      where.categories = {
        some: { OR: [{ id: query.categoryId }, { slug: query.categoryId }] },
      };
    }
    if (query.ville) {
      where.ville = { contains: query.ville, mode: 'insensitive' };
    }
    if (query.search) {
      where.OR = [
        { titre: { contains: query.search, mode: 'insensitive' } },
        { description: { contains: query.search, mode: 'insensitive' } },
        { ville: { contains: query.search, mode: 'insensitive' } },
      ];
    }
    if (query.userId) where.userId = query.userId;
    if (query.favoritedBy)
      where.favorites = { some: { userId: query.favoritedBy } };
    if (query.boostedBy) where.boosts = { some: { userId: query.boostedBy } };

    if (decoded) {
      const cursorDate = new Date(decoded.dt);
      where.AND = [
        ...(Array.isArray(where.AND) ? where.AND : []),
        {
          OR: [
            { createdAt: { lt: cursorDate } },
            { createdAt: cursorDate, id: { lt: decoded.id } },
          ],
        },
      ];
    }

    const rows = await this.prisma.plan.findMany({
      relationLoadStrategy: 'join',
      where,
      include: {
        media: { orderBy: { position: 'asc' } },
        categories: true,
        user: { select: { id: true, nom: true, avatarUrl: true } },
        _count: { select: { favorites: true, comments: true, boosts: true } },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });

    const page = buildCursorPage(rows, limit, (last) => ({
      k: 'plans',
      dt: new Date(last.createdAt).toISOString(),
      id: last.id,
    }));
    const items = await this.attachViewerState(
      page.items,
      query.viewerClerkId,
      viewerId,
    );

    return {
      items,
      nextCursor: page.nextCursor,
      hasMore: page.hasMore,
    };
  }

  async create(clerkId: string, dto: CreatePlanDto) {
    const [user, config] = await Promise.all([
      this.prisma.findUserByIdOrClerkId(clerkId),
      this.configuration.getConfiguration(),
    ]);
    if (!user) throw new NotFoundException('Utilisateur introuvable');
    const hasLatitude = typeof dto.latitude === 'number';
    const hasLongitude = typeof dto.longitude === 'number';
    const locationWasProvided =
      dto.latitude !== undefined || dto.longitude !== undefined;
    const coordinatesWereCleared =
      dto.latitude === null && dto.longitude === null;
    if (
      locationWasProvided &&
      !(hasLatitude && hasLongitude) &&
      !coordinatesWereCleared
    ) {
      throw new BadRequestException(
        'latitude et longitude doivent être fournies ensemble.',
      );
    }

    const media = this.normalizeMedia(dto.media);
    const ownerIds = Array.from(
      new Set(
        [user.id, user.clerkId, clerkId].filter((v): v is string => Boolean(v)),
      ),
    );
    for (const item of media) {
      this.mediaService.validateMediaReferenceSync({
        publicId: item.publicId,
        url: item.url,
        ownerId: ownerIds,
        expectedType: item.type,
        durationMs: item.durationMs,
      });
    }
    const eligibility = computeReelFormat(media, new Date(), {
      minPhotos: config.settings.minPhotos,
      photoSlideDurationMs: config.settings.photoSlideDurationMs,
    });

    const hasGpsCoordinates = hasLatitude && hasLongitude;
    const cityLocation = hasGpsCoordinates
      ? null
      : this.cityCoordinates(dto.ville);

    const plan = await this.prisma.$transaction(async (tx) => {
      const created = await tx.plan.create({
        data: {
          titre: dto.titre,
          description: dto.description,
          ville: dto.ville,
          budget: dto.budget?.trim() || null,
          whatsapp: dto.whatsapp?.trim() || null,
          latitude: dto.latitude ?? cityLocation?.lat ?? null,
          longitude: dto.longitude ?? cityLocation?.lng ?? null,
          locationSource: hasGpsCoordinates
            ? LocationSource.GPS
            : LocationSource.CITY,
          status: 'ACTIVE',
          showInReels: dto.showInReels ?? true,
          ...eligibility,
          musicTrackId: dto.musicTrackId ?? null,
          musicTitle: dto.musicTitle ?? null,
          musicArtist: dto.musicArtist ?? null,
          musicArtworkUrl: dto.musicArtworkUrl ?? null,
          musicStartSec: dto.musicStartSec ?? 0,
          muteVideoAudio: dto.muteVideoAudio ?? false,
          userId: user.id,
          media: { create: media },
          categories: {
            connect: dto.categoryIds.map((id) => ({ id })),
          },
        },
        include: {
          media: { orderBy: { position: 'asc' } },
          categories: true,
          user: { select: { id: true, nom: true, avatarUrl: true } },
        },
      });
      await this.planCards.upsertFromPlanId(tx, created.id, {
        isNewPlan: true,
      });
      return created;
    });
    await this.redis.bumpFeedRevision();
    if (this.redis.recordUserActivity) {
      runInBackground(this.redis.recordUserActivity(user.id));
    }
    if (this.fanout?.isEnabled()) {
      runInBackground(this.fanout.fanOutPlan(plan.id));
    }
    return plan;
  }

  async findOne(id: string, clerkId?: string) {
    const [plan, viewer] = await Promise.all([
      this.prisma.plan.findUnique({
        relationLoadStrategy: 'join',
        where: { id },
        include: {
          media: { orderBy: { position: 'asc' } },
          categories: true,
          user: { select: { id: true, nom: true, avatarUrl: true } },
          _count: { select: { favorites: true, comments: true, boosts: true } },
        },
      }),
      clerkId
        ? this.prisma.findUserByIdOrClerkId(clerkId)
        : Promise.resolve(null),
    ]);

    if (!plan) throw new NotFoundException('Plan introuvable');
    if (plan.status !== 'ACTIVE') {
      if (
        !viewer ||
        (plan.userId !== viewer.id &&
          viewer.role !== 'ADMIN' &&
          viewer.role !== 'MODERATOR')
      ) {
        throw new NotFoundException('Plan introuvable');
      }
    }
    const [enriched] = await this.attachViewerState(
      [plan],
      clerkId,
      viewer?.id,
    );
    return enriched;
  }

  async update(id: string, clerkId: string, dto: UpdatePlanDto) {
    const user = await this.prisma.findUserByIdOrClerkId(clerkId);
    if (!user) throw new NotFoundException('Utilisateur introuvable');

    const plan = await this.prisma.plan.findUnique({
      where: { id },
      include: { media: { orderBy: { position: 'asc' } } },
    });
    if (!plan) throw new NotFoundException('Plan introuvable');

    if (plan.userId !== user.id) {
      throw new ForbiddenException("Vous n'êtes pas l'auteur de ce plan");
    }

    const locationWasProvided =
      dto.latitude !== undefined || dto.longitude !== undefined;
    const hasLatitude = typeof dto.latitude === 'number';
    const hasLongitude = typeof dto.longitude === 'number';
    const coordinatesWereCleared =
      dto.latitude === null && dto.longitude === null;
    if (
      locationWasProvided &&
      !(hasLatitude && hasLongitude) &&
      !coordinatesWereCleared
    ) {
      throw new BadRequestException(
        'latitude et longitude doivent être fournies ensemble.',
      );
    }

    const cityChangedWithoutGps =
      dto.ville !== undefined &&
      !locationWasProvided &&
      plan.locationSource === LocationSource.CITY;
    const useCityLocation = coordinatesWereCleared || cityChangedWithoutGps;
    const cityLocation = useCityLocation
      ? this.cityCoordinates(dto.ville ?? plan.ville)
      : null;

    const media =
      dto.media === undefined ? undefined : this.normalizeMedia(dto.media);
    const config =
      media === undefined ? null : await this.configuration.getConfiguration();
    const eligibility =
      media === undefined
        ? undefined
        : computeReelFormat(media, new Date(), {
            minPhotos: config!.settings.minPhotos,
            photoSlideDurationMs: config!.settings.photoSlideDurationMs,
          });

    const updateData: Prisma.PlanUpdateInput = {
      ...(dto.titre !== undefined ? { titre: dto.titre } : {}),
      ...(dto.description !== undefined
        ? { description: dto.description }
        : {}),
      ...(dto.ville !== undefined ? { ville: dto.ville } : {}),
      ...(dto.budget !== undefined
        ? { budget: dto.budget?.trim() || null }
        : {}),
      ...(dto.whatsapp !== undefined
        ? { whatsapp: dto.whatsapp?.trim() || null }
        : {}),
      ...(hasLatitude && hasLongitude
        ? {
            latitude: dto.latitude,
            longitude: dto.longitude,
            locationSource: LocationSource.GPS,
          }
        : useCityLocation
          ? {
              latitude: cityLocation?.lat ?? null,
              longitude: cityLocation?.lng ?? null,
              locationSource: LocationSource.CITY,
            }
          : {}),
      ...(dto.showInReels !== undefined
        ? { showInReels: dto.showInReels }
        : {}),
      ...(dto.musicTrackId !== undefined
        ? { musicTrackId: dto.musicTrackId }
        : {}),
      ...(dto.musicTitle !== undefined ? { musicTitle: dto.musicTitle } : {}),
      ...(dto.musicArtist !== undefined
        ? { musicArtist: dto.musicArtist }
        : {}),
      ...(dto.musicArtworkUrl !== undefined
        ? { musicArtworkUrl: dto.musicArtworkUrl }
        : {}),
      ...(dto.musicStartSec !== undefined
        ? { musicStartSec: dto.musicStartSec }
        : {}),
      ...(dto.muteVideoAudio !== undefined
        ? { muteVideoAudio: dto.muteVideoAudio }
        : {}),
      ...(eligibility ?? {}),
      ...(media === undefined
        ? {}
        : {
            media: {
              deleteMany: {},
              create: media,
            },
          }),
      ...(dto.categoryIds !== undefined
        ? { categories: { set: dto.categoryIds.map((id) => ({ id })) } }
        : {}),
    };

    const updated = await this.prisma.$transaction(async (tx) => {
      const saved = await tx.plan.update({
        where: { id },
        data: updateData,
        include: { categories: true, media: { orderBy: { position: 'asc' } } },
      });
      await this.planCards.upsertFromPlanId(tx, saved.id);
      return saved;
    });
    await this.redis.bumpFeedRevision();
    return updated;
  }

  async remove(id: string, clerkId: string) {
    const user = await this.prisma.findUserByIdOrClerkId(clerkId);
    if (!user) throw new NotFoundException('Utilisateur introuvable');

    const plan = await this.prisma.plan.findUnique({ where: { id } });
    if (!plan) throw new NotFoundException('Plan introuvable');

    if (plan.userId !== user.id && user.role !== 'ADMIN') {
      throw new ForbiddenException(
        "Vous n'avez pas les droits pour supprimer ce plan",
      );
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.plan.delete({ where: { id } });
      await this.planCards.deleteByPlanId(tx, id);
    });
    await this.redis.bumpFeedRevision();
    if (this.fanout?.isEnabled()) {
      runInBackground(this.fanout.removePlan(id));
    }
    return { success: true, message: 'Plan supprimé avec succès' };
  }

  async mapSearch(
    query: {
      q?: string;
      ville?: string;
      categoryId?: string;
      cursor?: string;
      limit?: number;
    },
    viewerClerkId?: string,
  ) {
    const result = await this.findAll({
      cursor: query.cursor,
      limit: query.limit ?? 24,
      ville: query.ville,
      categoryId: query.categoryId,
      search: query.q,
      viewerClerkId,
    });
    return { ...result, plans: result.items };
  }
}
