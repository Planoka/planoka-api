import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { Resend } from 'resend';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { sendWebPushMessage, type VapidConfig } from './web-push.util';
import type { WebPushSubscriptionDto } from './dto/web-push-subscription.dto';

export interface InAppNotification {
  id: string;
  userId: string;
  type: 'boost' | 'comment' | 'follow' | 'system';
  title: string;
  message: string;
  planId?: string;
  actorId?: string;
  actorName?: string;
  actorAvatarUrl?: string | null;
  isRead: boolean;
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
    } else {
      this.logger.warn('RESEND_API_KEY non configuré. L\'envoi d\'emails sera simulé dans les logs.');
    }
  }

  /**
   * Envoie un email transactionnel via Resend
   */
  async sendEmail(to: string, subject: string, html: string): Promise<any> {
    const from = this.configService.get<string>('MAIL_FROM') || 'Planoka <noreply@planoka.app>';

    if (this.resend) {
      try {
        const { data, error } = await this.resend.emails.send({
          from,
          to,
          subject,
          html,
        });

        if (error) {
          this.logger.error(`Erreur Resend lors de l'envoi de l'email à ${to}:`, error);
          return { success: false, error };
        }

        this.logger.log(`[EMAIL] Envoyé avec succès à ${to}. ID: ${data?.id}`);
        return { success: true, data };
      } catch (err) {
        this.logger.error(`Erreur inattendue lors de l'envoi de l'email à ${to}:`, err);
        return { success: false, error: err };
      }
    } else {
      this.logger.log(`[EMAIL SIMULÉ] De: ${from} | Pour: ${to} | Sujet: ${subject}\nContenu: ${html}`);
      return { success: true, simulated: true };
    }
  }

  /**
   * Envoie une notification push via Expo Push API
   */
  async sendPushNotification(pushToken: string, title: string, body: string, data?: any) {
    if (!pushToken) return { success: false, error: 'Token push manquant' };

    // Vérifier si le token est un token Expo valide
    if (!pushToken.startsWith('ExponentPushToken[')) {
      this.logger.warn(`Token push invalide: ${pushToken}`);
      return { success: false, error: 'Token push invalide' };
    }

    try {
      const message = {
        to: pushToken,
        sound: 'default',
        title,
        body,
        data,
      };

      const response = await fetch('https://exp.host/--/api/v2/push/send', {
        method: 'POST',
        headers: {
          'Accept': 'application/json',
          'Accept-encoding': 'gzip, deflate',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(message),
      });

      if (!response.ok) {
        const errText = await response.text();
        this.logger.error(`Erreur de l'API Expo Push (${response.status}): ${errText}`);
        return { success: false, error: errText };
      }

      const resJson = await response.json();
      this.logger.log(`[PUSH] Envoyé à ${pushToken}: ${title} - ${body}`);
      return { success: true, data: resJson };
    } catch (error) {
      this.logger.error(`Erreur lors de l'envoi du push à ${pushToken}:`, error);
      return { success: false, error };
    }
  }

  private localizeNotification(
    input: {
      type: InAppNotification['type'];
      title: string;
      message: string;
      actorName?: string;
    },
    lang: 'fr' | 'en',
  ): { title: string; message: string } {
    if (lang === 'fr') {
      return { title: input.title, message: input.message };
    }
    const actor = input.actorName || 'Someone';
    if (input.type === 'follow') {
      return {
        title: 'New follower',
        message: `${actor} started following you`,
      };
    }
    if (input.type === 'boost') {
      return {
        title: 'New boost',
        message: `${actor} boosted your plan`,
      };
    }
    if (input.type === 'comment') {
      return {
        title: 'New comment',
        message: `${actor} commented on your plan`,
      };
    }
    if (input.title === 'Plan approuvé') {
      return {
        title: 'Plan approved',
        message: input.message.replace(/^Votre plan « (.+?) » est maintenant en ligne !$/, 'Your plan "$1" is now live!'),
      };
    }
    if (input.title === 'Plan non retenu') {
      return {
        title: 'Plan rejected',
        message: input.message.replace(/^Votre plan « (.+?) » n’a pas été validé par la modération\.$/, 'Your plan "$1" was not approved by moderation.'),
      };
    }
    if (input.title === 'Plan À la une') {
      return {
        title: 'Featured plan',
        message: input.message.replace(/^Votre plan « (.+?) » a été mis en avant !$/, 'Your plan "$1" has been featured!'),
      };
    }
    return { title: input.title, message: input.message };
  }

  async createInAppNotification(input: {
    userId: string;
    type: InAppNotification['type'];
    title: string;
    message: string;
    planId?: string;
    actorId?: string;
    actorName?: string;
    actorAvatarUrl?: string | null;
  }): Promise<InAppNotification | null> {
    if (!input.userId || (input.actorId && input.actorId === input.userId)) {
      return null;
    }

    const recipient = await this.prisma.user
      .findUnique({ where: { id: input.userId }, select: { langue: true } })
      .catch(() => null);
    const lang: 'fr' | 'en' = recipient?.langue === 'EN' ? 'en' : 'fr';
    const localized = this.localizeNotification(input, lang);

    const entry: InAppNotification = {
      id: randomUUID(),
      userId: input.userId,
      type: input.type,
      title: localized.title,
      message: localized.message,
      planId: input.planId,
      actorId: input.actorId,
      actorName: input.actorName,
      actorAvatarUrl: input.actorAvatarUrl ?? null,
      isRead: false,
      createdAt: new Date().toISOString(),
    };

    await this.redis.pushUserNotification(input.userId, entry);
    void this.sendWebPushToUser(input.userId, entry, lang);
    return entry;
  }

  getVapidPublicKey(): { publicKey: string | null; enabled: boolean } {
    const publicKey = this.configService.get<string>('VAPID_PUBLIC_KEY')?.trim() || null;
    const privateKey = this.configService.get<string>('VAPID_PRIVATE_KEY')?.trim() || null;
    return {
      publicKey,
      enabled: Boolean(publicKey && privateKey),
    };
  }

  private getVapidConfig(): VapidConfig | null {
    const publicKey = this.configService.get<string>('VAPID_PUBLIC_KEY')?.trim();
    const privateKey = this.configService.get<string>('VAPID_PRIVATE_KEY')?.trim();
    if (!publicKey || !privateKey) return null;
    const subject =
      this.configService.get<string>('VAPID_SUBJECT')?.trim() || 'mailto:notifications@planoka.cm';
    return { publicKey, privateKey, subject };
  }

  async subscribeWebPush(clerkId: string, dto: WebPushSubscriptionDto) {
    const user = await this.prisma.findUserByIdOrClerkId(clerkId);
    if (!user) throw new NotFoundException('Utilisateur introuvable');
    await this.redis.saveWebPushSubscription(user.id, {
      endpoint: dto.endpoint,
      keys: { p256dh: dto.keys.p256dh, auth: dto.keys.auth },
    });
    return { success: true };
  }

  async unsubscribeWebPush(clerkId: string, endpoint: string) {
    const user = await this.prisma.findUserByIdOrClerkId(clerkId);
    if (!user) throw new NotFoundException('Utilisateur introuvable');
    await this.redis.removeWebPushSubscription(user.id, endpoint);
    return { success: true };
  }

  private async sendWebPushToUser(
    userId: string,
    entry: InAppNotification,
    lang: 'fr' | 'en' = 'fr',
  ): Promise<void> {
    const vapid = this.getVapidConfig();
    if (!vapid) return;
    const subscriptions = await this.redis.getWebPushSubscriptions(userId);
    if (subscriptions.length === 0) return;

    const url = entry.planId ? `/${lang}/plans/${entry.planId}` : `/${lang}/notifications`;
    const payload = {
      title: entry.title || 'Planoka',
      body: entry.message,
      url,
      tag: `planoka-${entry.type}-${entry.planId || entry.id}`,
      type: entry.type,
      notificationId: entry.id,
    };

    await Promise.allSettled(
      subscriptions.map(async (sub) => {
        try {
          const result = await sendWebPushMessage(sub, payload, vapid);
          if (result.expired) {
            await this.redis.removeWebPushSubscription(userId, sub.endpoint);
          }
        } catch (error) {
          this.logger.warn(
            `Échec envoi Web Push: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }),
    );
  }

  async getUserNotifications(clerkId: string, page = 1, limit = 20) {
    const user = await this.prisma.findUserByIdOrClerkId(clerkId);
    if (!user) throw new NotFoundException('Utilisateur introuvable');

    const all = await this.redis.getUserNotifications<InAppNotification>(user.id);
    const unreadCount = all.filter((n) => !n.isRead).length;
    const safeLimit = Math.min(Math.max(1, limit), 50);
    const start = (Math.max(1, page) - 1) * safeLimit;
    const items = all.slice(start, start + safeLimit);

    return {
      items,
      unreadCount,
      total: all.length,
    };
  }

  async markAsRead(clerkId: string, notificationId: string) {
    const user = await this.prisma.findUserByIdOrClerkId(clerkId);
    if (!user) throw new NotFoundException('Utilisateur introuvable');

    const all = await this.redis.getUserNotifications<InAppNotification>(user.id);
    const updated = all.map((n) => (n.id === notificationId ? { ...n, isRead: true } : n));
    await this.redis.replaceUserNotifications(user.id, updated);
    return {
      success: true,
      unreadCount: updated.filter((n) => !n.isRead).length,
    };
  }

  async markAllAsRead(clerkId: string) {
    const user = await this.prisma.findUserByIdOrClerkId(clerkId);
    if (!user) throw new NotFoundException('Utilisateur introuvable');

    const all = await this.redis.getUserNotifications<InAppNotification>(user.id);
    const updated = all.map((n) => ({ ...n, isRead: true }));
    await this.redis.replaceUserNotifications(user.id, updated);
    return { success: true, unreadCount: 0 };
  }
}
