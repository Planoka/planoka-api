import { Global, Module } from '@nestjs/common';
import { NotificationsService } from './notifications.service';
import {
  NotificationsController,
  PushController,
} from './notifications.controller';

@Global()
@Module({
  controllers: [NotificationsController, PushController],
  providers: [NotificationsService],
  exports: [NotificationsService],
})
export class NotificationsModule {}
