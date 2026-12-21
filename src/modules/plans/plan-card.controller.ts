import {
  Controller,
  Get,
  Headers,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { timingSafeEqual } from 'node:crypto';
import { Public } from '../auth/roles.decorator';
import { PlanCardService } from './plan-card.service';

@ApiTags('internal')
@Public()
@Controller('internal/cron/plan-cards')
export class PlanCardController {
  constructor(private readonly planCardService: PlanCardService) {}

  private assertCronSecret(authHeader?: string) {
    const secret = process.env.CRON_SECRET;
    if (!secret) {
      throw new UnauthorizedException('CRON_SECRET non configuré.');
    }
    const token = authHeader?.startsWith('Bearer ')
      ? authHeader.slice(7).trim()
      : '';
    const a = Buffer.from(token);
    const b = Buffer.from(secret);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new UnauthorizedException('Secret cron invalide.');
    }
  }

  @Get('reconcile')
  async reconcile(@Headers('authorization') authHeader?: string) {
    this.assertCronSecret(authHeader);
    return this.planCardService.reconcileAll();
  }

  @Get('refresh-popularity')
  async refreshPopularity(@Headers('authorization') authHeader?: string) {
    this.assertCronSecret(authHeader);
    return this.planCardService.refreshPopularity();
  }
}
