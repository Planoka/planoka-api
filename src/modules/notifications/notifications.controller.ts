import { Controller, Get, Param, Patch, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../auth/current-user.decorator';
import { NotificationsService } from './notifications.service';

@ApiTags('notifications')
@ApiBearerAuth('Clerk JWT')
@Controller('notifications')
export class NotificationsController {
  constructor(private readonly notificationsService: NotificationsService) {}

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
