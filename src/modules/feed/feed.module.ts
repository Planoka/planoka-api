import { Module } from '@nestjs/common';
import { FeedService } from './feed.service';
import { FeedController } from './feed.controller';
import { FeedConfigurationService } from './feed-config.service';
import { FeedFanoutService } from './feed-fanout.service';

@Module({
  controllers: [FeedController],
  providers: [FeedService, FeedConfigurationService, FeedFanoutService],
  exports: [FeedService, FeedConfigurationService, FeedFanoutService],
})
export class FeedModule {}
