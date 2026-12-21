import {
  BadRequestException,
  Controller,
  Get,
  Headers,
  Query,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import { timingSafeEqual } from 'node:crypto';
import type { Response } from 'express';
import { FeedService } from './feed.service';
import { CurrentUser } from '../auth/current-user.decorator';
import { Public } from '../auth/roles.decorator';
import { PublicCache } from '../../common/decorators/public-cache.decorator';
import { ApiBearerAuth, ApiQuery, ApiTags } from '@nestjs/swagger';

@ApiTags('feed')
@ApiBearerAuth('Clerk JWT')
@Controller('feed')
export class FeedController {
  constructor(private readonly feedService: FeedService) {}

  // Feed personnalisé — utilisateurs connectés
  @Get('recommended')
  @ApiQuery({ name: 'cursor', required: false })
  @ApiQuery({ name: 'limit', required: false, example: 6 })
  @ApiQuery({ name: 'sessionId', required: false })
  @ApiQuery({ name: 'refresh', required: false, example: false })
  async getRecommended(
    @CurrentUser() user: { clerkId: string },
    @Query('cursor') cursor: string | undefined,
    @Query('limit') limit: string | undefined,
    @Query('sessionId') sessionId: string | undefined,
    @Query('refresh') refresh: string | undefined,
    @Res({ passthrough: true }) response: Response,
  ) {
    if (refresh !== undefined && refresh !== 'true' && refresh !== 'false') {
      throw new BadRequestException('refresh doit valoir true ou false.');
    }
    const result = await this.feedService.getRecommended(user.clerkId, {
      cursor,
      limit: limit === undefined || limit === '' ? undefined : Number(limit),
      sessionId,
      refresh: refresh === 'true',
    });
    response.setHeader('X-Feed-Session-Id', result.sessionId);
    return {
      items: result.items,
      nextCursor: result.nextCursor,
      hasMore: result.hasMore,
    };
  }

  // Top boosts de la semaine — public (visiteurs non connectés)
  @Public()
  @PublicCache(60, 300)
  @Get('top')
  @ApiQuery({ name: 'cursor', required: false })
  @ApiQuery({ name: 'limit', required: false, example: 10 })
  getTopWeekly(
    @Query('cursor') cursor: string | undefined,
    @Query('limit') limit: string | undefined,
    @CurrentUser() user?: { clerkId?: string },
  ) {
    return this.feedService.getTopWeekly(user?.clerkId, {
      cursor,
      limit: limit === undefined || limit === '' ? undefined : Number(limit),
    });
  }

  @Public()
  @Get('cron/prewarm')
  async prewarmSnapshots(
    @Headers('authorization') authHeader?: string,
    @Query('limit') limit?: string,
  ) {
    const secret = process.env.CRON_SECRET;
    if (!secret) throw new UnauthorizedException('CRON_SECRET non configuré.');
    const token = authHeader?.startsWith('Bearer ')
      ? authHeader.slice(7).trim()
      : '';
    const a = Buffer.from(token);
    const b = Buffer.from(secret);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new UnauthorizedException('Secret cron invalide.');
    }
    return this.feedService.prewarmActiveUsers(
      limit ? Math.min(Math.max(1, Number(limit)), 500) : 100,
    );
  }
}
