import { Injectable, NotFoundException, ForbiddenException, BadRequestException } from '@nestjs/common';
import { LocationSource, MediaProcessingStatus, PlanMediaType, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { CreatePlanDto } from './dto/create-plan.dto';
import { UpdatePlanDto } from './dto/update-plan.dto';
import { assertExclusiveMedia, computeReelFormat } from './reel-format';
import { FeedConfigurationService } from '../feed/feed-config.service';

@Injectable()
export class PlansService {
  constructor(
    private prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly configuration: FeedConfigurationService,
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
      throw new BadRequestException('Les positions des médias doivent être uniques et commencer à zéro.');
    }

    return sorted.map((item) => ({
      ...item,
      processingStatus:
        item.type === PlanMediaType.PHOTO
          ? MediaProcessingStatus.READY
          : MediaProcessingStatus.PROCESSING,
    }));
  }

  private cityCoordinates(ville: string) {
    const cities: Record<string, { lat: number; lng: number }> = {
      yaounde: { lat: 3.848, lng: 11.5021 }, douala: { lat: 4.0511, lng: 9.7679 },
      buea: { lat: 4.156, lng: 9.2413 }, kribi: { lat: 2.9355, lng: 9.9079 },
      limbe: { lat: 4.0205, lng: 9.1932 }, bafoussam: { lat: 5.4781, lng: 10.4174 },
      garoua: { lat: 9.3014, lng: 13.3977 }, bertoua: { lat: 4.5773, lng: 13.6846 },
    };
    const key = ville.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    const base = cities[key] || { lat: 3.848, lng: 11.5021 };
    return base;
  }

  private cityFallback(ville: string, seed: string) {
    const base = this.cityCoordinates(ville);
    let hash = 0;
    for (const char of seed) hash = (hash * 31 + char.charCodeAt(0)) | 0;
    const latOffset = (((hash % 1000) / 1000) - 0.5) * 0.06;
    const lngOffset = ((((hash >> 8) % 1000) / 1000) - 0.5) * 0.06;
    return { latitude: base.lat + latOffset, longitude: base.lng + lngOffset };
  }

  async findAll(query: {
    page?: number;
    limit?: number;
    categoryId?: string;
    ville?: string;
    userId?: string;
    favoritedBy?: string;
    boostedBy?: string;
    search?: string;
  }) {
    const page = Number(query.page) || 1;
    const limit = Number(query.limit) || 20;
    const skip = (page - 1) * limit;

    const where: any = {};

    if (query.categoryId) {
      where.categories = { some: { OR: [{ id: query.categoryId }, { slug: query.categoryId }] } };
    }
    if (query.ville) {
      where.ville = { contains: query.ville, mode: 'insensitive' };
    }
    if (query.search) {
      where.OR = [
        { titre: { contains: query.search, mode: 'insensitive' } },
        { description: { contains: query.search, mode: 'insensitive' } },
        { ville: { contains: query.search, mode: 'insensitive' } },
        { categories: { some: { OR: [
          { nomFr: { contains: query.search, mode: 'insensitive' } },
          { nomEn: { contains: query.search, mode: 'insensitive' } },
        ] } } },
      ];
    }

    // Plans créés par un utilisateur spécifique (profil)
    if (query.userId) {
      where.userId = query.userId;
    }

    // Plans mis en favoris par un utilisateur
    if (query.favoritedBy) {
      where.favorites = { some: { userId: query.favoritedBy } };
    }

    // Plans boostés par un utilisateur
    if (query.boostedBy) {
      where.boosts = { some: { userId: query.boostedBy } };
    }

    const [data, total] = await Promise.all([
      this.prisma.plan.findMany({
        where,
        include: {
          media: { orderBy: { position: 'asc' } },
          categories: true,
          user: { select: { id: true, nom: true, avatarUrl: true } },
          _count: { select: { favorites: true, comments: true, boosts: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.plan.count({ where }),
    ]);

    return {
      data,
      meta: {
        total,
        page,
        lastPage: Math.ceil(total / limit),
      },
    };
  }

  async create(clerkId: string, dto: CreatePlanDto) {
    const user = await this.prisma.findUserByIdOrClerkId(clerkId);
    if (!user) throw new NotFoundException('Utilisateur introuvable');
    const media = this.normalizeMedia(dto.media);
    const config = await this.configuration.getConfiguration();
    const eligibility = computeReelFormat(media, new Date(), {
      minPhotos: config.settings.minPhotos,
      photoSlideDurationMs: config.settings.photoSlideDurationMs,
    });

    const fallback = dto.latitude === undefined || dto.longitude === undefined
      ? this.cityFallback(dto.ville, `${dto.titre}:${dto.ville}`)
      : null;

    const plan = await this.prisma.plan.create({
      data: {
        titre: dto.titre,
        description: dto.description,
        ville: dto.ville,
        latitude: dto.latitude ?? fallback?.latitude,
        longitude: dto.longitude ?? fallback?.longitude,
        locationSource: dto.latitude !== undefined && dto.longitude !== undefined
          ? LocationSource.GPS
          : LocationSource.CITY,
        showInReels: dto.showInReels ?? true,
        ...eligibility,
        userId: user.id,
        media: { create: media },
        categories: {
          connect: dto.categoryIds.map(id => ({ id })),
        },
      },
      include: {
        media: { orderBy: { position: 'asc' } },
        categories: true,
        user: { select: { id: true, nom: true, avatarUrl: true } },
      },
    });
    await this.redis.bumpFeedRevision();
    return plan;
  }

  async findOne(id: string) {
    const plan = await this.prisma.plan.findUnique({
      where: { id },
      include: {
        media: { orderBy: { position: 'asc' } },
        categories: true,
        user: { select: { id: true, nom: true, avatarUrl: true } },
        _count: { select: { favorites: true, comments: true, boosts: true } },
      },
    });

    if (!plan) throw new NotFoundException('Plan introuvable');
    return plan;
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
      throw new ForbiddenException('Vous n\'êtes pas l\'auteur de ce plan');
    }

    const media = dto.media === undefined ? undefined : this.normalizeMedia(dto.media);
    const config = media === undefined ? null : await this.configuration.getConfiguration();
    const eligibility =
      media === undefined
        ? undefined
        : computeReelFormat(media, new Date(), {
            minPhotos: config!.settings.minPhotos,
            photoSlideDurationMs: config!.settings.photoSlideDurationMs,
          });

    const updateData: Prisma.PlanUpdateInput = {
      ...(dto.titre !== undefined ? { titre: dto.titre } : {}),
      ...(dto.description !== undefined ? { description: dto.description } : {}),
      ...(dto.ville !== undefined ? { ville: dto.ville } : {}),
      ...(dto.latitude !== undefined ? { latitude: dto.latitude } : {}),
      ...(dto.longitude !== undefined ? { longitude: dto.longitude } : {}),
      ...(dto.latitude !== undefined && dto.longitude !== undefined
        ? { locationSource: LocationSource.GPS }
        : {}),
      ...(dto.showInReels !== undefined ? { showInReels: dto.showInReels } : {}),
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

    const updated = await this.prisma.plan.update({
      where: { id },
      data: updateData,
      include: { categories: true, media: { orderBy: { position: 'asc' } } },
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
      throw new ForbiddenException('Vous n\'avez pas les droits pour supprimer ce plan');
    }

    await this.prisma.plan.delete({ where: { id } });
    await this.redis.bumpFeedRevision();
    return { success: true, message: 'Plan supprimé avec succès' };
  }

  async mapSearch(query: { q?: string; ville?: string; categoryId?: string; page?: number; limit?: number }) {
    const result = await this.findAll({
      page: query.page,
      limit: query.limit || 100,
      ville: query.ville,
      categoryId: query.categoryId,
      search: query.q,
    });
    return { ...result, plans: result.data };
  }
}
