import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { Resend } from 'resend';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';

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
    const from = this.configService.get<string>('MAIL_FROM') || 'Planoka <noreply@planoka.com>';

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

    const entry: InAppNotification = {
      id: randomUUID(),
      userId: input.userId,
      type: input.type,
      title: input.title,
      message: input.message,
      planId: input.planId,
      actorId: input.actorId,
      actorName: input.actorName,
      actorAvatarUrl: input.actorAvatarUrl ?? null,
      isRead: false,
      createdAt: new Date().toISOString(),
    };

    await this.redis.pushUserNotification(input.userId, entry);
    return entry;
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
