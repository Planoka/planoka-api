import { Module } from '@nestjs/common';
import { FeedService } from './feed.service';
import { FeedController } from './feed.controller';
import { FeedConfigurationService } from './feed-config.service';

@Module({
  controllers: [FeedController],
  providers: [FeedService, FeedConfigurationService],
  exports: [FeedService, FeedConfigurationService],
})
export class FeedModule {}
