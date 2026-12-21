import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { RateLimitMiddleware } from './common/middleware/rate-limit.middleware';
import { RequestTimingMiddleware } from './common/middleware/request-timing.middleware';
import { ConfigModule } from '@nestjs/config';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { PrismaModule } from './prisma/prisma.module';
import { AuthModule } from './modules/auth/auth.module';
import { UsersModule } from './modules/users/users.module';
import { CategoriesModule } from './modules/categories/categories.module';
import { MediaModule } from './modules/media/media.module';
import { PlansModule } from './modules/plans/plans.module';
import { PlanCardModule } from './modules/plans/plan-card.module';
import { CommentsModule } from './modules/comments/comments.module';
import { InteractionsModule } from './modules/interactions/interactions.module';
import { RedisModule } from './redis/redis.module';
import { FeedModule } from './modules/feed/feed.module';
import { EventsModule } from './modules/events/events.module';
import { ReportsModule } from './modules/reports/reports.module';
import { AdminModule } from './modules/admin/admin.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { SearchModule } from './modules/search/search.module';
import { ReelsModule } from './modules/reels/reels.module';
import { MusicModule } from './modules/music/music.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    PrismaModule,
    AuthModule,
    UsersModule,
    CategoriesModule,
    MediaModule,
    PlanCardModule,
    PlansModule,
    CommentsModule,
    InteractionsModule,
    RedisModule,
    FeedModule,
    EventsModule,
    ReportsModule,
    AdminModule,
    NotificationsModule,
    SearchModule,
    ReelsModule,
    MusicModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(RequestTimingMiddleware, RateLimitMiddleware).forRoutes('*');
  }
}
