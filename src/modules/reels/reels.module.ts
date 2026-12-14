import { Module } from '@nestjs/common';
import { FeedModule } from '../feed/feed.module';
import { ReelsController } from './reels.controller';
import { ReelsService } from './reels.service';

@Module({
  imports: [FeedModule],
  controllers: [ReelsController],
  providers: [ReelsService],
})
export class ReelsModule {}
