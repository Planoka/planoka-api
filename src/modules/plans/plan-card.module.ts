import { Global, Module } from '@nestjs/common';
import { PlanCardService } from './plan-card.service';
import { PlanCardController } from './plan-card.controller';

@Global()
@Module({
  controllers: [PlanCardController],
  providers: [PlanCardService],
  exports: [PlanCardService],
})
export class PlanCardModule {}
