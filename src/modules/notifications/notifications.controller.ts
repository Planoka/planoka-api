import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Param,
  Patch,
  Post,
  Query,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../auth/current-user.decorator';
import { Public } from '../auth/roles.decorator';
import { NotificationsService } from './notifications.service';
import {
  WebPushSubscriptionDto,
  WebPushUnsubscribeDto,
} from './dto/web-push-subscription.dto';
import { MarkNotificationsReadDto } from './dto/mark-notifications-read.dto';
import { UpdateNotificationPreferencesDto } from './dto/update-notification-preferences.dto';

@ApiTags('notifications')
@ApiBearerAuth('Clerk JWT')
@Controller('notifications')
export class NotificationsController {
  constructor(private readonly notificationsService: NotificationsService) {}

  @Public()
  @Get('vapid-public-key')
  @ApiOperation({
    summary: 'Récupérer la clé publique VAPID pour les notifications Web Push',
  })
  getVapidPublicKey() {
    return this.notificationsService.getVapidPublicKey();
  }

  @Post('push/subscribe')
  @ApiOperation({
    summary: 'Enregistrer un abonnement Web Push pour l’appareil courant',
  })
  subscribeWebPush(
    @CurrentUser() user: { clerkId: string },
    @Body() dto: WebPushSubscriptionDto,
  ) {
    return this.notificationsService.subscribeWebPush(user.clerkId, dto);
  }

  @Post('push/unsubscribe')
  @ApiOperation({
    summary: 'Supprimer un abonnement Web Push pour l’appareil courant',
  })
  unsubscribeWebPush(
    @CurrentUser() user: { clerkId: string },
    @Body() dto: WebPushUnsubscribeDto,
  ) {
    return this.notificationsService.unsubscribeWebPush(
      user.clerkId,
      dto.endpoint,
    );
  }

  @Get()
  @ApiOperation({
    summary:
      'Lister les notifications de l’utilisateur connecté (pagination curseur)',
  })
  findAll(
    @CurrentUser() user: { clerkId: string },
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ) {
    return this.notificationsService.getUserNotifications(user.clerkId, {
      cursor,
      limit: limit === undefined || limit === '' ? undefined : Number(limit),
    });
  }

  @Get('unread-count')
  @ApiOperation({ summary: 'Compter les notifications non lues' })
  getUnreadCount(@CurrentUser() user: { clerkId: string }) {
    return this.notificationsService.getUnreadCount(user.clerkId);
  }

  @Patch('read')
  @ApiOperation({
    summary: 'Marquer des notifications (ids ou toutes) comme lues',
  })
  markRead(
    @CurrentUser() user: { clerkId: string },
    @Body() dto: MarkNotificationsReadDto,
  ) {
    return this.notificationsService.markRead(user.clerkId, dto);
  }

  @Patch('read-all')
  @ApiOperation({ summary: 'Marquer toutes les notifications comme lues' })
  markAllAsRead(@CurrentUser() user: { clerkId: string }) {
    return this.notificationsService.markAllAsRead(user.clerkId);
  }

  @Patch(':id/read')
  @ApiOperation({ summary: 'Marquer une notification comme lue' })
  markAsRead(
    @CurrentUser() user: { clerkId: string },
    @Param('id') id: string,
  ) {
    return this.notificationsService.markAsRead(user.clerkId, id);
  }

  @Get('preferences')
  @ApiOperation({ summary: 'Récupérer les préférences de notification' })
  getPreferences(@CurrentUser() user: { clerkId: string }) {
    return this.notificationsService.getPreferences(user.clerkId);
  }

  @Patch('preferences')
  @ApiOperation({ summary: 'Mettre à jour les préférences de notification' })
  updatePreferences(
    @CurrentUser() user: { clerkId: string },
    @Body() dto: UpdateNotificationPreferencesDto,
  ) {
    return this.notificationsService.updatePreferences(user.clerkId, dto);
  }

  @Post('test')
  @ApiOperation({
    summary: 'Envoyer une notification push de test à l’utilisateur connecté',
  })
  sendTestPush(@CurrentUser() user: { clerkId: string }) {
    return this.notificationsService.sendTestPush(user.clerkId);
  }

  @Public()
  @Get('cron/flush-quiet-hours')
  @ApiOperation({
    summary:
      'Vercel Cron : envoyer les notifications push mises en attente la nuit',
  })
  flushQuietHours(@Headers('authorization') authHeader?: string) {
    const cronSecret = process.env.CRON_SECRET?.trim();
    if (cronSecret && authHeader !== `Bearer ${cronSecret}`) {
      throw new UnauthorizedException();
    }
    return this.notificationsService.flushQuietHoursQueue();
  }
}

@ApiTags('push')
@ApiBearerAuth('Clerk JWT')
@Controller('push')
export class PushController {
  constructor(private readonly notificationsService: NotificationsService) {}

  @Post('subscription')
  @ApiOperation({ summary: 'Enregistrer un abonnement Web Push' })
  subscribe(
    @CurrentUser() user: { clerkId: string },
    @Body() dto: WebPushSubscriptionDto,
  ) {
    return this.notificationsService.subscribeWebPush(user.clerkId, dto);
  }

  @Delete('subscription')
  @ApiOperation({ summary: 'Révoquer un abonnement Web Push' })
  unsubscribe(
    @CurrentUser() user: { clerkId: string },
    @Body() dto: WebPushUnsubscribeDto,
  ) {
    return this.notificationsService.unsubscribeWebPush(
      user.clerkId,
      dto.endpoint,
    );
  }
}
