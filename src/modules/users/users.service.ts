import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { UpdateUserDto } from './dto/update-user.dto';
import { RedisService } from '../../redis/redis.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PlanCardService } from '../plans/plan-card.service';
import {
  BaseCursorPayload,
  buildCursorPage,
  decodeCursor,
  parseBoundedLimit,
} from '../../common/pagination/cursor';

interface UserListCursor extends BaseCursorPayload {
  k: 'favorites' | 'followers' | 'following';
  dt: string;
  id: string;
}

const userProfileFields = {
  id: true,
  clerkId: true,
  nom: true,
  email: true,
  avatarUrl: true,
  role: true,
  langue: true,
  theme: true,
  ville: true,
  onboardingCompletedAt: true,
  termsVersion: true,
  privacyVersion: true,
  rulesVersion: true,
  consentAcceptedAt: true,
  createdAt: true,
  updatedAt: true,
};

@Injectable()
export class UsersService {
  constructor(
    private prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly notifications: NotificationsService,
    private readonly planCards: PlanCardService,
  ) {}

  async getMyProfile(clerkId: string) {
    const user = await this.prisma.user.findFirst({
      where: { OR: [{ clerkId }, { id: clerkId }] },
      select: {
        ...userProfileFields,
        interests: { include: { categorie: true } },
        _count: {
          select: {
            plans: true,
            favorites: true,
            boosts: true,
            followers: true,
            following: true,
          },
        },
      },
    });
    if (!user) throw new NotFoundException('Utilisateur introuvable');
    return user;
  }

  async updateProfile(clerkId: string, dto: UpdateUserDto) {
    const user = await this.prisma.findUserByIdOrClerkId(clerkId);
    if (!user) throw new NotFoundException('Utilisateur introuvable');

    const { onboardingCompleted, ...rest } = dto;
    const data: Record<string, unknown> = { ...rest };
    if (onboardingCompleted === true) {
      data.onboardingCompletedAt = user.onboardingCompletedAt ?? new Date();
    }

    const updated = await this.prisma.user.update({
      where: { id: user.id },
      data,
      select: userProfileFields,
    });
    if (dto.ville !== undefined) {
      await Promise.all([
        this.redis.bumpFeedRevision(),
        this.redis.invalidateUserFeedSnapshot(user.id),
      ]);
    }
    if (dto.nom !== undefined || dto.avatarUrl !== undefined) {
      void this.planCards
        .syncAuthorChange(user.id, updated.nom, updated.avatarUrl)
        .catch(() => {});
    }
    return updated;
  }

  async recordConsent(
    clerkId: string,
    dto: {
      termsVersion: string;
      privacyVersion: string;
      rulesVersion: string;
      acceptedAt?: string;
    },
  ) {
    const user = await this.prisma.findUserByIdOrClerkId(clerkId);
    if (!user) throw new NotFoundException('Utilisateur introuvable');

    const acceptedAt = dto.acceptedAt ? new Date(dto.acceptedAt) : new Date();
    return this.prisma.user.update({
      where: { id: user.id },
      data: {
        termsVersion: dto.termsVersion,
        privacyVersion: dto.privacyVersion,
        rulesVersion: dto.rulesVersion,
        consentAcceptedAt: acceptedAt,
      },
      select: userProfileFields,
    });
  }

  async getPublicProfile(userId: string, viewerClerkId?: string) {
    const [user, viewer] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          nom: true,
          avatarUrl: true,
          ville: true,
          createdAt: true,
          _count: {
            select: {
              plans: { where: { status: 'ACTIVE' } },
              followers: true,
              following: true,
            },
          },
        },
      }),
      viewerClerkId
        ? this.prisma.findUserByIdOrClerkId(viewerClerkId)
        : Promise.resolve(null),
    ]);

    if (!user) throw new NotFoundException('Utilisateur introuvable');

    const isOwnProfile = Boolean(viewer && viewer.id === userId);
    const [ownPlansCount, followRow, plans] = await Promise.all([
      isOwnProfile
        ? this.prisma.plan.count({
            where: {
              userId: user.id,
              status: { in: ['ACTIVE', 'PENDING', 'REJECTED'] },
            },
          })
        : Promise.resolve(null),
      viewer && !isOwnProfile
        ? this.prisma.follow.findUnique({
            where: {
              followerId_followingId: {
                followerId: viewer.id,
                followingId: userId,
              },
            },
            select: { id: true },
          })
        : Promise.resolve(null),
      this.prisma.plan.findMany({
        relationLoadStrategy: 'join',
        where: {
          userId: user.id,
          status: isOwnProfile
            ? { in: ['ACTIVE', 'PENDING', 'REJECTED'] }
            : 'ACTIVE',
        },
        orderBy: { createdAt: 'desc' },
        take: 50,
        include: {
          media: { orderBy: { position: 'asc' } },
          categories: true,
          user: { select: { id: true, nom: true, avatarUrl: true } },
          _count: { select: { favorites: true, comments: true, boosts: true } },
        },
      }),
    ]);

    const plansCount = ownPlansCount ?? user._count.plans;
    const isFollowing = Boolean(followRow);

    const planIds = plans.map((p) => p.id);
    const viewRows = planIds.length
      ? await this.prisma.userEvent.groupBy({
          by: ['planId'],
          where: { planId: { in: planIds }, eventType: 'VIEW' },
          _count: { id: true },
        })
      : [];
    const viewsByPlan = new Map(
      viewRows.map((row) => [row.planId, row._count.id]),
    );
    const enrichedPlans = plans.map((plan) => ({
      ...plan,
      viewsCount: viewsByPlan.get(plan.id) ?? 0,
    }));

    return {
      id: user.id,
      nom: user.nom,
      avatarUrl: user.avatarUrl,
      ville: user.ville,
      createdAt: user.createdAt,
      _count: {
        plans: plansCount,
        followers: user._count.followers,
        following: user._count.following,
      },
      followersCount: user._count.followers,
      followingCount: user._count.following,
      plansCount,
      isFollowing,
      isOwnProfile,
      plans: enrichedPlans,
    };
  }

  async getMyFavorites(
    clerkId: string,
    options: { cursor?: string; limit?: number } = {},
  ) {
    const user = await this.prisma.findUserByIdOrClerkId(clerkId);
    if (!user) throw new NotFoundException('Utilisateur introuvable');

    const limit = parseBoundedLimit(options.limit, 20, 50);
    const decoded = options.cursor
      ? decodeCursor<UserListCursor>(options.cursor, 'favorites')
      : null;
    const cursorDate = decoded ? new Date(decoded.dt) : null;

    const rows = await this.prisma.favorite.findMany({
      where: {
        userId: user.id,
        plan: { status: 'ACTIVE' },
        ...(cursorDate && decoded
          ? {
              OR: [
                { createdAt: { lt: cursorDate } },
                { createdAt: cursorDate, id: { lt: decoded.id } },
              ],
            }
          : {}),
      },
      include: {
        plan: {
          include: {
            media: { orderBy: { position: 'asc' } },
            categories: true,
            user: { select: { id: true, nom: true, avatarUrl: true } },
          },
        },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });

    return buildCursorPage(rows, limit, (last) => ({
      k: 'favorites',
      dt: new Date(last.createdAt).toISOString(),
      id: last.id,
    }));
  }

  async getFollowers(
    userId: string,
    options: { cursor?: string; limit?: number } = {},
  ) {
    const limit = parseBoundedLimit(options.limit, 20, 50);
    const decoded = options.cursor
      ? decodeCursor<UserListCursor>(options.cursor, 'followers')
      : null;
    const cursorDate = decoded ? new Date(decoded.dt) : null;

    const rows = await this.prisma.follow.findMany({
      where: {
        followingId: userId,
        ...(cursorDate && decoded
          ? {
              OR: [
                { createdAt: { lt: cursorDate } },
                { createdAt: cursorDate, id: { lt: decoded.id } },
              ],
            }
          : {}),
      },
      select: {
        id: true,
        createdAt: true,
        follower: {
          select: { id: true, nom: true, avatarUrl: true, ville: true },
        },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });

    const page = buildCursorPage(rows, limit, (last) => ({
      k: 'followers',
      dt: new Date(last.createdAt).toISOString(),
      id: last.id,
    }));
    return {
      items: page.items.map((r) => r.follower),
      nextCursor: page.nextCursor,
      hasMore: page.hasMore,
    };
  }

  async getFollowing(
    userId: string,
    options: { cursor?: string; limit?: number } = {},
  ) {
    const limit = parseBoundedLimit(options.limit, 20, 50);
    const decoded = options.cursor
      ? decodeCursor<UserListCursor>(options.cursor, 'following')
      : null;
    const cursorDate = decoded ? new Date(decoded.dt) : null;

    const rows = await this.prisma.follow.findMany({
      where: {
        followerId: userId,
        ...(cursorDate && decoded
          ? {
              OR: [
                { createdAt: { lt: cursorDate } },
                { createdAt: cursorDate, id: { lt: decoded.id } },
              ],
            }
          : {}),
      },
      select: {
        id: true,
        createdAt: true,
        following: {
          select: { id: true, nom: true, avatarUrl: true, ville: true },
        },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });

    const page = buildCursorPage(rows, limit, (last) => ({
      k: 'following',
      dt: new Date(last.createdAt).toISOString(),
      id: last.id,
    }));
    return {
      items: page.items.map((r) => r.following),
      nextCursor: page.nextCursor,
      hasMore: page.hasMore,
    };
  }

  async setMyInterests(clerkId: string, categoryIds: string[]) {
    const user = await this.prisma.findUserByIdOrClerkId(clerkId);
    if (!user) throw new NotFoundException('Utilisateur introuvable');

    const uniqueIds = Array.from(new Set(categoryIds ?? []));
    if (uniqueIds.length > 0) {
      const existingCount = await this.prisma.category.count({
        where: { id: { in: uniqueIds } },
      });
      if (existingCount !== uniqueIds.length) {
        throw new BadRequestException(
          'Une ou plusieurs catégories sont introuvables',
        );
      }
    }

    await this.prisma.userInterest.deleteMany({ where: { userId: user.id } });

    if (uniqueIds.length > 0) {
      await this.prisma.userInterest.createMany({
        data: uniqueIds.map((categoryId) => ({
          userId: user.id,
          categorieId: categoryId,
        })),
      });
    }
    await Promise.all([
      this.redis.bumpFeedRevision(),
      this.redis.invalidateUserFeedSnapshot(user.id),
    ]);

    return { success: true, message: 'Intérêts mis à jour avec succès' };
  }

  async setCategoryHidden(
    clerkId: string,
    categoryId: string,
    hidden: boolean,
  ) {
    const user = await this.prisma.findUserByIdOrClerkId(clerkId);
    if (!user) throw new NotFoundException('Utilisateur introuvable');
    await this.prisma.userCategoryPreference.upsert({
      where: { userId_categoryId: { userId: user.id, categoryId } },
      create: { userId: user.id, categoryId, hidden },
      update: { hidden },
    });
    await Promise.all([
      this.redis.bumpFeedRevision(),
      this.redis.invalidateUserFeedSnapshot(user.id),
    ]);
    return { categoryId, hidden };
  }

  // ── Follow / Unfollow ─────────────────────────────────────────
  async toggleFollow(viewerClerkId: string, targetUserId: string) {
    const viewer = await this.prisma.findUserByIdOrClerkId(viewerClerkId);
    if (!viewer) throw new NotFoundException('Utilisateur introuvable');

    const target = await this.prisma.user.findUnique({
      where: { id: targetUserId },
    });
    if (!target) throw new NotFoundException('Utilisateur cible introuvable');

    if (viewer.id === targetUserId) {
      throw new NotFoundException('Vous ne pouvez pas vous suivre vous-même');
    }

    const existing = await this.prisma.follow.findUnique({
      where: {
        followerId_followingId: {
          followerId: viewer.id,
          followingId: targetUserId,
        },
      },
    });

    if (existing) {
      await this.prisma.follow.delete({ where: { id: existing.id } });
      await Promise.all([
        this.redis.bumpFeedRevision(),
        this.redis.invalidateUserFeedSnapshot(viewer.id),
      ]);
      return { following: false, message: 'Abonnement retiré' };
    } else {
      await this.prisma.follow.create({
        data: { followerId: viewer.id, followingId: targetUserId },
      });
      await this.notifications.createInAppNotification({
        userId: targetUserId,
        type: 'follow',
        title: 'Nouvel abonné',
        message: `${viewer.nom} s’est abonné à votre profil`,
        actorId: viewer.id,
        actorName: viewer.nom,
        actorAvatarUrl: viewer.avatarUrl,
      });
      await Promise.all([
        this.redis.bumpFeedRevision(),
        this.redis.invalidateUserFeedSnapshot(viewer.id),
      ]);
      return { following: true, message: 'Abonné avec succès' };
    }
  }

  async deleteMyAccount(clerkId: string) {
    const user = await this.prisma.findUserByIdOrClerkId(clerkId);
    if (!user) throw new NotFoundException('Utilisateur introuvable');

    await this.prisma.$transaction([
      this.prisma.userEvent.deleteMany({ where: { userId: user.id } }),
      this.prisma.report.deleteMany({ where: { userId: user.id } }),
      this.prisma.favorite.deleteMany({ where: { userId: user.id } }),
      this.prisma.boost.deleteMany({ where: { userId: user.id } }),
      this.prisma.comment.deleteMany({ where: { userId: user.id } }),
      this.prisma.follow.deleteMany({
        where: { OR: [{ followerId: user.id }, { followingId: user.id }] },
      }),
      this.prisma.userCategoryPreference.deleteMany({
        where: { userId: user.id },
      }),
      this.prisma.planCard.deleteMany({ where: { authorId: user.id } }),
      this.prisma.plan.deleteMany({ where: { userId: user.id } }),
      this.prisma.user.delete({ where: { id: user.id } }),
    ]);

    await Promise.all([
      this.redis.del(`notifications:user:${user.id}`),
      this.redis.bumpFeedRevision(),
    ]);

    return {
      success: true,
      message: 'Compte et données personnelles supprimés',
    };
  }
}
