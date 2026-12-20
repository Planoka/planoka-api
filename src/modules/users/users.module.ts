import { Module } from '@nestjs/common';
import { UsersController, MeConsentController } from './users.controller';
import { UsersService } from './users.service';

@Module({
  controllers: [UsersController, MeConsentController],
  providers: [UsersService],
  exports: [UsersService],
})
export class UsersModule {}
