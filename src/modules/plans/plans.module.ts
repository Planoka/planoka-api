import { Module } from '@nestjs/common';
import { PlansService } from './plans.service';
import { PlansController } from './plans.controller';
import { FeedModule } from '../feed/feed.module';
import { MediaModule } from '../media/media.module';

@Module({
  imports: [FeedModule, MediaModule],
  controllers: [PlansController],
  providers: [PlansService],
  exports: [PlansService],
})
export class PlansModule {}
