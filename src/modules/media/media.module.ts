import { Module } from '@nestjs/common';
import { MediaService } from './media.service';
import { MediaController } from './media.controller';
import { CloudinaryWebhookController } from './cloudinary-webhook.controller';
import { FeedModule } from '../feed/feed.module';

@Module({
  imports: [FeedModule],
  controllers: [MediaController, CloudinaryWebhookController],
  providers: [MediaService],
  exports: [MediaService],
})
export class MediaModule {}
