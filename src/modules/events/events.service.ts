import {
  BadRequestException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { PlanCardService } from '../plans/plan-card.service';
import { CreateEventDto } from './dto/create-event.dto';
import { EventType, UsageSurface } from '@prisma/client';

@Injectable()
export class EventsService {
  constructor(
    private prisma: PrismaService,
    private readonly redis: RedisService,
    @Optional() private readonly planCards?: PlanCardService,
  ) {}

  async create(clerkId: string, dto: CreateEventDto) {
    const user = await this.prisma.findUserByIdOrClerkId(clerkId);
    if (!user) throw new NotFoundException('Utilisateur introuvable');

    const plan = await this.prisma.plan.findUnique({
      where: { id: dto.planId },
      select: { status: true },
    });
    if (!plan || plan.status !== 'ACTIVE') {
      throw new NotFoundException('Plan introuvable');
    }

    if (
      dto.watchMs !== undefined &&
      dto.durationMs !== undefined &&
      dto.watchMs > dto.durationMs
    ) {
      throw new BadRequestException('watchMs ne peut pas dépasser durationMs.');
    }
    if (dto.clientEventId) {
      const existing = await this.prisma.userEvent.findUnique({
        where: {
          userId_clientEventId: {
            userId: user.id,
            clientEventId: dto.clientEventId,
          },
        },
      });
      if (existing) return existing;
    }
    const saved = await this.prisma.userEvent.create({
      data: {
        eventType: dto.type,
        planId: dto.planId,
        userId: user.id,
        surface: dto.surface,
        watchMs: dto.watchMs,
        durationMs: dto.durationMs,
        mediaIndex: dto.mediaIndex,
        sessionId: dto.sessionId,
        feedSource: dto.feedSource,
        clientEventId: dto.clientEventId,
      },
    });
    if (dto.type === EventType.VIEW && this.planCards) {
      await this.planCards.adjustCounters(this.prisma, dto.planId, { views: 1 });
    }
    if (
      dto.sessionId &&
      (dto.type === EventType.IMPRESSION || dto.type === EventType.VIEW) &&
      (dto.surface === UsageSurface.FEED || dto.surface === UsageSurface.REELS)
    ) {
      await this.redis.addToSet(
        `feed:seen:${user.id}:${dto.sessionId}`,
        [dto.planId],
        30 * 60,
      );
    }
    return saved;
  }
}
