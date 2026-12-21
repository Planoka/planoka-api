import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { waitUntil } from '@vercel/functions';
import { Prisma } from '@prisma/client';
import { Resend } from 'resend';
import { PrismaService } from '../../prisma/prisma.service';
import {
  BaseCursorPayload,
  buildCursorPage,
  decodeCursor,
  parseBoundedLimit,
} from '../../common/pagination/cursor';

interface NotificationsCursor extends BaseCursorPayload {
  k: 'notifications';
  dt: string;
  id: string;
}
import { RedisService } from '../../redis/redis.service';
import {
  sendWebPushMessage,
  type VapidConfig,
  type WebPushPayload,
} from './web-push.util';
import type { WebPushSubscriptionDto } from './dto/web-push-subscription.dto';
import type { UpdateNotificationPreferencesDto } from './dto/update-notification-preferences.dto';
import {
  DEFAULT_NOTIFICATION_PREFS,
  evaluatePushDecision,
  FOLLOWER_AGGREGATION_WINDOW_MS,
  formatBoostAggregateText,
  formatCategoryDigestText,
  formatFollowerAggregateText,
  formatPlanStatusText,
  type NotificationPreferenceInput,
  type NotificationType,
} from './notification-policy';

export interface NotificationItemView {
  id: string;
  userId: string;
  type: NotificationType;
  actorId: string | null;
  planId: string | null;
  groupKey: string | null;
  data: Record<string, unknown>;
  title: string;
  message: string;
  actorName?: string;
  actorAvatarUrl?: string | null;
  isRead: boolean;
  readAt: string | null;
  createdAt: string;
}

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);
  private resend: Resend | null = null;

  constructor(
    private readonly configService: ConfigService,
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {
    const resendApiKey = this.configService.get<string>('RESEND_API_KEY');
    if (resendApiKey) {
      this.resend = new Resend(resendApiKey);
    }
  }

  private scheduleBackground(task: Promise<unknown>): void {
    try {
      waitUntil(
        task.catch((err) =>
          this.logger.warn(`Async push error: ${String(err)}`),
        ),
      );
    } catch {
      void task.catch((err) =>
        this.logger.warn(`Async push error: ${String(err)}`),
      );
    }
  }

  async sendEmail(
    to: string,
    subject: string,
    html: string,
  ): Promise<{ success: boolean }> {
    const from =
      this.configService.get<string>('MAIL_FROM') ||
      'Planoka <noreply@planoka.app>';
    if (!this.resend) {
      this.logger.log(`[EMAIL SIMULATED] Subject: ${subject}`);
      return { success: true };
    }
    try {
      const { error } = await this.resend.emails.send({
        from,
        to,
        subject,
        html,
      });
      if (error) return { success: false };
      return { success: true };
    } catch {
      return { success: false };
    }
  }

  getVapidPublicKey(): { publicKey: string | null; enabled: boolean } {
    const publicKey =
      this.configService.get<string>('VAPID_PUBLIC_KEY')?.trim() || null;
    const privateKey =
      this.configService.get<string>('VAPID_PRIVATE_KEY')?.trim() || null;
    return {
      publicKey,
      enabled: Boolean(publicKey && privateKey),
    };
  }

  private getVapidConfig(): VapidConfig | null {
    const publicKey = this.configService
      .get<string>('VAPID_PUBLIC_KEY')
      ?.trim();
    const privateKey = this.configService
      .get<string>('VAPID_PRIVATE_KEY')
      ?.trim();
    if (!publicKey || !privateKey) return null;
    const subject =
      this.configService.get<string>('VAPID_SUBJECT')?.trim() ||
      'mailto:notifications@planoka.app';
    return { publicKey, privateKey, subject };
  }

  private async getUserPrefs(
    userId: string,
  ): Promise<NotificationPreferenceInput> {
    const pref = await this.prisma.notificationPreference.findUnique({
      where: { userId },
    });
    if (!pref) return DEFAULT_NOTIFICATION_PREFS;
    return {
      pushEnabled: pref.pushEnabled,
      newFollower: pref.newFollower,
      boost: pref.boost,
      categoryPlans: pref.categoryPlans,
      planStatus: pref.planStatus,
      commentsInApp: pref.commentsInApp,
    };
  }

  async getPreferences(clerkId: string) {
    const user = await this.prisma.findUserByIdOrClerkId(clerkId);
    if (!user) throw new NotFoundException('Utilisateur introuvable');

    const pref = await this.prisma.notificationPreference.upsert({
      where: { userId: user.id },
      create: { userId: user.id },
      update: {},
    });
    return pref;
  }

  async updatePreferences(
    clerkId: string,
    dto: UpdateNotificationPreferencesDto,
  ) {
    const user = await this.prisma.findUserByIdOrClerkId(clerkId);
    if (!user) throw new NotFoundException('Utilisateur introuvable');

    return this.prisma.notificationPreference.upsert({
      where: { userId: user.id },
      create: {
        userId: user.id,
        ...dto,
      },
      update: dto,
    });
  }

  async subscribeWebPush(clerkId: string, dto: WebPushSubscriptionDto) {
    const user = await this.prisma.findUserByIdOrClerkId(clerkId);
    if (!user) throw new NotFoundException('Utilisateur introuvable');

    const locale = dto.locale ?? (user.langue === 'EN' ? 'en' : 'fr');
    await this.prisma.pushSubscription.upsert({
      where: { endpoint: dto.endpoint },
      create: {
        userId: user.id,
        endpoint: dto.endpoint,
        p256dh: dto.keys.p256dh,
        auth: dto.keys.auth,
        userAgent: dto.userAgent ?? null,
        locale,
        revokedAt: null,
      },
      update: {
        userId: user.id,
        p256dh: dto.keys.p256dh,
        auth: dto.keys.auth,
        userAgent: dto.userAgent ?? null,
        locale,
        revokedAt: null,
      },
    });
    return { success: true };
  }

  async unsubscribeWebPush(clerkId: string, endpoint: string) {
    const user = await this.prisma.findUserByIdOrClerkId(clerkId);
    if (!user) throw new NotFoundException('Utilisateur introuvable');

    await this.prisma.pushSubscription.updateMany({
      where: { userId: user.id, endpoint },
      data: { revokedAt: new Date() },
    });
    return { success: true };
  }

  private getDoualaDayKey(now: Date = new Date()): string {
    const wat = new Date(now.getTime() + 60 * 60 * 1000);
    return wat.toISOString().slice(0, 10);
  }

  private async getDailyPushCount(userId: string): Promise<number> {
    const key = `push:daily:${userId}:${this.getDoualaDayKey()}`;
    const raw = await this.redis.get(key).catch(() => null);
    return raw ? Number(raw) || 0 : 0;
  }

  private async incrementDailyPushCount(userId: string): Promise<void> {
    const key = `push:daily:${userId}:${this.getDoualaDayKey()}`;
    try {
      const current = await this.getDailyPushCount(userId);
      await this.redis.set(key, String(current + 1), 60 * 60 * 26);
    } catch {
      // Ignore Redis transient errors
    }
  }

  private async dispatchOrQueuePush(params: {
    userId: string;
    type: NotificationType;
    actorId?: string | null;
    payload: WebPushPayload;
    categoryKey?: string;
    boostCount?: number;
    lastBoostPushAt?: Date | null;
    categoryPushSentToday?: boolean;
    isWindowFocused?: boolean;
  }): Promise<void> {
    const prefs = await this.getUserPrefs(params.userId);
    const dailyPushCount = await this.getDailyPushCount(params.userId);

    const decision = evaluatePushDecision({
      type: params.type,
      recipientId: params.userId,
      actorId: params.actorId,
      prefs,
      dailyPushCount,
      categoryPushSentToday: params.categoryPushSentToday,
      boostCount: params.boostCount,
      lastBoostPushAt: params.lastBoostPushAt,
      isWindowFocused: params.isWindowFocused,
    });

    if (decision.action === 'skip') return;

    if (decision.action === 'queue') {
      await this.prisma.scheduledPush.create({
        data: {
          userId: params.userId,
          payload: params.payload as unknown as Prisma.InputJsonValue,
          tag: params.payload.tag,
          categoryKey: params.categoryKey ?? null,
          sendAfter: decision.sendAfter,
        },
      });
      return;
    }

    await this.deliverWebPush(
      params.userId,
      params.payload,
      params.type !== 'PLAN_STATUS',
    );
  }

  private async deliverWebPush(
    userId: string,
    payload: WebPushPayload,
    countTowardDailyCap = true,
  ): Promise<number> {
    const vapid = this.getVapidConfig();
    if (!vapid) return 0;

    const subs = await this.prisma.pushSubscription.findMany({
      where: { userId, revokedAt: null },
      select: {
        id: true,
        endpoint: true,
        p256dh: true,
        auth: true,
        locale: true,
      },
    });
    if (subs.length === 0) return 0;

    let delivered = 0;
    await Promise.allSettled(
      subs.map(async (sub) => {
        try {
          const result = await sendWebPushMessage(
            {
              endpoint: sub.endpoint,
              keys: { p256dh: sub.p256dh, auth: sub.auth },
            },
            payload,
            vapid,
          );
          if (result.expired) {
            await this.prisma.pushSubscription
              .delete({ where: { id: sub.id } })
              .catch(() => {});
          } else {
            delivered += 1;
            await this.prisma.pushSubscription
              .update({
                where: { id: sub.id },
                data: { lastUsedAt: new Date() },
              })
              .catch(() => {});
          }
        } catch {
          // Never log push endpoints or secrets
          this.logger.warn('Web push delivery failed for a subscription');
        }
      }),
    );

    if (delivered > 0 && countTowardDailyCap) {
      await this.incrementDailyPushCount(userId);
    }
    return delivered;
  }

  async sendTestPush(clerkId: string) {
    const user = await this.prisma.findUserByIdOrClerkId(clerkId);
    if (!user) throw new NotFoundException('Utilisateur introuvable');
    const lang: 'fr' | 'en' = user.langue === 'EN' ? 'en' : 'fr';

    const payload: WebPushPayload = {
      title: 'Planoka',
      body:
        lang === 'en'
          ? 'Push notifications are working on this device!'
          : 'Les notifications fonctionnent sur cet appareil !',
      url: `/${lang}/notifications`,
      tag: `planoka-test-${user.id}`,
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
    };

    const delivered = await this.deliverWebPush(user.id, payload, false);
    return { success: true, delivered };
  }

  async flushQuietHoursQueue(
    limit = 100,
  ): Promise<{ processed: number; sent: number }> {
    const now = new Date();
    const pending = await this.prisma.scheduledPush.findMany({
      where: { sentAt: null, sendAfter: { lte: now } },
      orderBy: { sendAfter: 'asc' },
      take: limit,
    });

    let sent = 0;
    for (const item of pending) {
      const payload = item.payload as unknown as WebPushPayload;
      const delivered = await this.deliverWebPush(item.userId, payload, true);
      await this.prisma.scheduledPush.update({
        where: { id: item.id },
        data: { sentAt: new Date() },
      });
      if (delivered > 0) sent += 1;
    }

    return { processed: pending.length, sent };
  }

  // ── N2 Event Creators ─────────────────────────────────────────

  async notifyNewFollower(input: {
    recipientId: string;
    actorId: string;
    actorName: string;
    actorAvatarUrl?: string | null;
  }) {
    if (!input.recipientId || input.recipientId === input.actorId) return null;

    const recipient = await this.prisma.user.findUnique({
      where: { id: input.recipientId },
      select: { langue: true },
    });
    const lang: 'fr' | 'en' = recipient?.langue === 'EN' ? 'en' : 'fr';

    const windowStart = new Date(Date.now() - FOLLOWER_AGGREGATION_WINDOW_MS);
    const groupKey = `follow:${input.recipientId}`;

    const existing = await this.prisma.notification.findFirst({
      where: {
        userId: input.recipientId,
        type: 'NEW_FOLLOWER',
        groupKey,
        createdAt: { gte: windowStart },
      },
      orderBy: { createdAt: 'desc' },
    });

    let count = 1;
    let notificationId: string;

    if (existing) {
      const prevData = (existing.data ?? {}) as Record<string, unknown>;
      const prevActors = Array.isArray(prevData.actorIds)
        ? (prevData.actorIds as string[])
        : [];
      if (prevActors.includes(input.actorId)) {
        return existing;
      }
      const nextActors = [input.actorId, ...prevActors];
      count = nextActors.length;
      const text = formatFollowerAggregateText(input.actorName, count, lang);
      const updated = await this.prisma.notification.update({
        where: { id: existing.id },
        data: {
          actorId: input.actorId,
          readAt: null,
          data: {
            title: text.title,
            message: text.body,
            actorName: input.actorName,
            actorAvatarUrl: input.actorAvatarUrl ?? null,
            actorIds: nextActors,
            count,
          },
        },
      });
      notificationId = updated.id;
    } else {
      const text = formatFollowerAggregateText(input.actorName, 1, lang);
      const created = await this.prisma.notification.create({
        data: {
          userId: input.recipientId,
          type: 'NEW_FOLLOWER',
          actorId: input.actorId,
          groupKey,
          data: {
            title: text.title,
            message: text.body,
            actorName: input.actorName,
            actorAvatarUrl: input.actorAvatarUrl ?? null,
            actorIds: [input.actorId],
            count: 1,
          },
        },
      });
      notificationId = created.id;
    }

    const text = formatFollowerAggregateText(input.actorName, count, lang);
    const unreadCount = await this.countUnread(input.recipientId);
    this.scheduleBackground(
      this.dispatchOrQueuePush({
        userId: input.recipientId,
        type: 'NEW_FOLLOWER',
        actorId: input.actorId,
        payload: {
          title: text.title,
          body: text.body,
          url: `/${lang}/users/${input.actorId}`,
          tag: groupKey,
          icon: '/icons/icon-192.png',
          badge: '/icons/icon-192.png',
          unreadCount,
        },
      }),
    );

    return { id: notificationId };
  }

  async notifyPlanBoosted(input: {
    recipientId: string;
    planId: string;
    planTitle: string;
    actorId: string;
    actorName: string;
    actorAvatarUrl?: string | null;
    totalBoosts: number;
  }) {
    if (!input.recipientId || input.recipientId === input.actorId) return null;

    const recipient = await this.prisma.user.findUnique({
      where: { id: input.recipientId },
      select: { langue: true },
    });
    const lang: 'fr' | 'en' = recipient?.langue === 'EN' ? 'en' : 'fr';
    const groupKey = `boost:${input.planId}`;

    const existing = await this.prisma.notification.findFirst({
      where: {
        userId: input.recipientId,
        type: 'PLAN_BOOSTED',
        groupKey,
      },
      orderBy: { createdAt: 'desc' },
    });

    const prevData = (existing?.data ?? {}) as Record<string, unknown>;
    const lastBoostPushAt =
      typeof prevData.lastPushAt === 'string'
        ? new Date(prevData.lastPushAt)
        : null;
    const text = formatBoostAggregateText(
      input.planTitle,
      input.totalBoosts,
      input.actorName,
      lang,
    );

    if (existing) {
      await this.prisma.notification.update({
        where: { id: existing.id },
        data: {
          actorId: input.actorId,
          readAt: null,
          data: {
            ...prevData,
            title: text.title,
            message: text.body,
            planTitle: input.planTitle,
            actorName: input.actorName,
            actorAvatarUrl: input.actorAvatarUrl ?? null,
            count: input.totalBoosts,
            lastPushAt: new Date().toISOString(),
          },
        },
      });
    } else {
      await this.prisma.notification.create({
        data: {
          userId: input.recipientId,
          type: 'PLAN_BOOSTED',
          actorId: input.actorId,
          planId: input.planId,
          groupKey,
          data: {
            title: text.title,
            message: text.body,
            planTitle: input.planTitle,
            actorName: input.actorName,
            actorAvatarUrl: input.actorAvatarUrl ?? null,
            count: input.totalBoosts,
            lastPushAt: new Date().toISOString(),
          },
        },
      });
    }

    const unreadCount = await this.countUnread(input.recipientId);
    this.scheduleBackground(
      this.dispatchOrQueuePush({
        userId: input.recipientId,
        type: 'PLAN_BOOSTED',
        actorId: input.actorId,
        boostCount: input.totalBoosts,
        lastBoostPushAt,
        payload: {
          title: text.title,
          body: text.body,
          url: `/${lang}/plans/${input.planId}`,
          tag: groupKey,
          icon: '/icons/icon-192.png',
          badge: '/icons/icon-192.png',
          unreadCount,
        },
      }),
    );

    return { success: true };
  }

  async notifyPlanStatus(input: {
    recipientId: string;
    planId: string;
    planTitle: string;
    status: 'ACTIVE' | 'REJECTED';
    reason?: string;
  }) {
    if (!input.recipientId) return null;

    const recipient = await this.prisma.user.findUnique({
      where: { id: input.recipientId },
      select: { langue: true },
    });
    const lang: 'fr' | 'en' = recipient?.langue === 'EN' ? 'en' : 'fr';
    const text = formatPlanStatusText(
      input.planTitle,
      input.status,
      input.reason,
      lang,
    );

    const created = await this.prisma.notification.create({
      data: {
        userId: input.recipientId,
        type: 'PLAN_STATUS',
        planId: input.planId,
        groupKey: `status:${input.planId}:${input.status}`,
        data: {
          title: text.title,
          message: text.body,
          planTitle: input.planTitle,
          status: input.status,
          ...(input.reason ? { reason: input.reason } : {}),
        },
      },
    });

    const unreadCount = await this.countUnread(input.recipientId);
    this.scheduleBackground(
      this.dispatchOrQueuePush({
        userId: input.recipientId,
        type: 'PLAN_STATUS',
        payload: {
          title: text.title,
          body: text.body,
          url: `/${lang}/plans/${input.planId}`,
          tag: `planoka-status-${input.planId}`,
          icon: '/icons/icon-192.png',
          badge: '/icons/icon-192.png',
          unreadCount,
        },
      }),
    );

    return created;
  }

  async notifyNewPlanInCategory(input: {
    planId: string;
    authorId: string;
    categoryId: string;
    categoryNameFr: string;
    categoryNameEn: string;
    city: string;
  }) {
    const interestedUsers = await this.prisma.user.findMany({
      where: {
        id: { not: input.authorId },
        ville: input.city,
        interests: { some: { categorieId: input.categoryId } },
      },
      select: { id: true, langue: true },
      take: 250,
    });

    const dayKey = this.getDoualaDayKey();

    for (const user of interestedUsers) {
      const lang: 'fr' | 'en' = user.langue === 'EN' ? 'en' : 'fr';
      const catName =
        lang === 'en' ? input.categoryNameEn : input.categoryNameFr;
      const groupKey = `cat:${input.categoryId}:${input.city}:${dayKey}`;

      const existing = await this.prisma.notification.findFirst({
        where: {
          userId: user.id,
          type: 'NEW_PLAN_IN_CATEGORY',
          groupKey,
        },
      });

      let count = 1;
      let categoryPushSentToday = false;
      if (existing) {
        const prev = (existing.data ?? {}) as Record<string, unknown>;
        count = Number(prev.count ?? 1) + 1;
        categoryPushSentToday = true;
        const text = formatCategoryDigestText(count, catName, input.city, lang);
        await this.prisma.notification.update({
          where: { id: existing.id },
          data: {
            planId: input.planId,
            readAt: null,
            data: {
              title: text.title,
              message: text.body,
              categoryName: catName,
              city: input.city,
              count,
            },
          },
        });
      } else {
        const text = formatCategoryDigestText(1, catName, input.city, lang);
        await this.prisma.notification.create({
          data: {
            userId: user.id,
            type: 'NEW_PLAN_IN_CATEGORY',
            planId: input.planId,
            groupKey,
            data: {
              title: text.title,
              message: text.body,
              categoryName: catName,
              city: input.city,
              count: 1,
            },
          },
        });
      }

      const text = formatCategoryDigestText(count, catName, input.city, lang);
      const unreadCount = await this.countUnread(user.id);
      this.scheduleBackground(
        this.dispatchOrQueuePush({
          userId: user.id,
          type: 'NEW_PLAN_IN_CATEGORY',
          categoryKey: groupKey,
          categoryPushSentToday,
          payload: {
            title: text.title,
            body: text.body,
            url: `/${lang}/plans/${input.planId}`,
            tag: groupKey,
            icon: '/icons/icon-192.png',
            badge: '/icons/icon-192.png',
            unreadCount,
          },
        }),
      );
    }
  }

  /**
   * Compatibility adapter for existing callers (comments, admin, etc.)
   */
  async createInAppNotification(input: {
    userId: string;
    type: 'boost' | 'comment' | 'follow' | 'system';
    title: string;
    message: string;
    planId?: string;
    actorId?: string;
    actorName?: string;
    actorAvatarUrl?: string | null;
  }) {
    if (!input.userId || (input.actorId && input.actorId === input.userId)) {
      return null;
    }

    if (input.type === 'follow' && input.actorId) {
      return this.notifyNewFollower({
        recipientId: input.userId,
        actorId: input.actorId,
        actorName: input.actorName || '',
        actorAvatarUrl: input.actorAvatarUrl,
      });
    }

    if (input.type === 'comment') {
      const prefs = await this.getUserPrefs(input.userId);
      if (!prefs.commentsInApp) return null;

      return this.prisma.notification.create({
        data: {
          userId: input.userId,
          type: 'COMMENT',
          actorId: input.actorId ?? null,
          planId: input.planId ?? null,
          groupKey: input.planId ? `comment:${input.planId}` : null,
          data: {
            title: input.title,
            message: input.message,
            actorName: input.actorName ?? null,
            actorAvatarUrl: input.actorAvatarUrl ?? null,
          },
        },
      });
    }

    if (
      input.type === 'system' &&
      input.planId &&
      (input.title === 'Plan approuvé' || input.title === 'Plan non retenu')
    ) {
      return this.notifyPlanStatus({
        recipientId: input.userId,
        planId: input.planId,
        planTitle: input.message,
        status: input.title === 'Plan approuvé' ? 'ACTIVE' : 'REJECTED',
      });
    }

    const created = await this.prisma.notification.create({
      data: {
        userId: input.userId,
        type: input.type === 'boost' ? 'PLAN_BOOSTED' : 'SYSTEM',
        actorId: input.actorId ?? null,
        planId: input.planId ?? null,
        data: {
          title: input.title,
          message: input.message,
          actorName: input.actorName ?? null,
          actorAvatarUrl: input.actorAvatarUrl ?? null,
        },
      },
    });
    return created;
  }

  private async countUnread(userId: string): Promise<number> {
    return this.prisma.notification.count({
      where: { userId, readAt: null },
    });
  }

  async getUnreadCount(clerkId: string): Promise<{ unreadCount: number }> {
    const user = await this.prisma.findUserByIdOrClerkId(clerkId);
    if (!user) throw new NotFoundException('Utilisateur introuvable');
    return { unreadCount: await this.countUnread(user.id) };
  }

  async getUserNotifications(
    clerkId: string,
    opts: { cursor?: string; limit?: number },
  ) {
    const user = await this.prisma.findUserByIdOrClerkId(clerkId);
    if (!user) throw new NotFoundException('Utilisateur introuvable');

    const safeLimit = parseBoundedLimit(opts.limit, 20, 50);
    const decoded = opts.cursor
      ? decodeCursor<NotificationsCursor>(opts.cursor, 'notifications')
      : null;
    const cursorDate = decoded ? new Date(decoded.dt) : null;

    const [rows, unreadCount] = await Promise.all([
      this.prisma.notification.findMany({
        where: {
          userId: user.id,
          ...(cursorDate && decoded
            ? {
                OR: [
                  { createdAt: { lt: cursorDate } },
                  { createdAt: cursorDate, id: { lt: decoded.id } },
                ],
              }
            : {}),
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: safeLimit + 1,
      }),
      this.countUnread(user.id),
    ]);

    const page = buildCursorPage(rows, safeLimit, (last) => ({
      k: 'notifications',
      dt: new Date(last.createdAt).toISOString(),
      id: last.id,
    }));
    const sliced = page.items;
    const nextCursor = page.nextCursor;
    const hasMore = page.hasMore;

    const items: NotificationItemView[] = sliced.map((row) => {
      const data = (row.data ?? {}) as Record<string, unknown>;
      return {
        id: row.id,
        userId: row.userId,
        type: row.type,
        actorId: row.actorId,
        planId: row.planId,
        groupKey: row.groupKey,
        data,
        title: typeof data.title === 'string' ? data.title : 'Planoka',
        message: typeof data.message === 'string' ? data.message : '',
        actorName:
          typeof data.actorName === 'string' ? data.actorName : undefined,
        actorAvatarUrl:
          typeof data.actorAvatarUrl === 'string' ? data.actorAvatarUrl : null,
        isRead: row.readAt !== null,
        readAt: row.readAt ? row.readAt.toISOString() : null,
        createdAt: row.createdAt.toISOString(),
      };
    });

    return {
      items,
      nextCursor,
      hasMore,
      unreadCount,
    };
  }

  async markRead(clerkId: string, body: { ids?: string[]; all?: boolean }) {
    const user = await this.prisma.findUserByIdOrClerkId(clerkId);
    if (!user) throw new NotFoundException('Utilisateur introuvable');

    const now = new Date();
    if (body.all) {
      await this.prisma.notification.updateMany({
        where: { userId: user.id, readAt: null },
        data: { readAt: now },
      });
    } else if (Array.isArray(body.ids) && body.ids.length > 0) {
      await this.prisma.notification.updateMany({
        where: { userId: user.id, id: { in: body.ids }, readAt: null },
        data: { readAt: now },
      });
    }

    return {
      success: true,
      unreadCount: await this.countUnread(user.id),
    };
  }

  async markAsRead(clerkId: string, notificationId: string) {
    return this.markRead(clerkId, { ids: [notificationId] });
  }

  async markAllAsRead(clerkId: string) {
    return this.markRead(clerkId, { all: true });
  }
}
