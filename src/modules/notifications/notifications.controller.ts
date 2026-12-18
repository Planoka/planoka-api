import { Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../auth/current-user.decorator';
import { Public } from '../auth/roles.decorator';
import { NotificationsService } from './notifications.service';
import {
  WebPushSubscriptionDto,
  WebPushUnsubscribeDto,
} from './dto/web-push-subscription.dto';

@ApiTags('notifications')
@ApiBearerAuth('Clerk JWT')
@Controller('notifications')
export class NotificationsController {
  constructor(private readonly notificationsService: NotificationsService) {}

  @Public()
  @Get('vapid-public-key')
  @ApiOperation({ summary: 'Récupérer la clé publique VAPID pour les notifications Web Push' })
  getVapidPublicKey() {
    return this.notificationsService.getVapidPublicKey();
  }

  @Post('push/subscribe')
  @ApiOperation({ summary: 'Enregistrer un abonnement Web Push pour l’appareil courant' })
  subscribeWebPush(
    @CurrentUser() user: { clerkId: string },
    @Body() dto: WebPushSubscriptionDto,
  ) {
    return this.notificationsService.subscribeWebPush(user.clerkId, dto);
  }

  @Post('push/unsubscribe')
  @ApiOperation({ summary: 'Supprimer un abonnement Web Push pour l’appareil courant' })
  unsubscribeWebPush(
    @CurrentUser() user: { clerkId: string },
    @Body() dto: WebPushUnsubscribeDto,
  ) {
    return this.notificationsService.unsubscribeWebPush(user.clerkId, dto.endpoint);
  }

  @Get()
  @ApiOperation({ summary: 'Lister les notifications de l’utilisateur connecté' })
  findAll(
    @CurrentUser() user: { clerkId: string },
    @Query('page') page = '1',
    @Query('limit') limit = '20',
  ) {
    return this.notificationsService.getUserNotifications(
      user.clerkId,
      Number(page) || 1,
      Number(limit) || 20,
    );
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
}
