import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { AccountsModule } from '../accounts/accounts.module.js';
import { EmailsModule } from '../emails/emails.module.js';
import { UsersService } from './users.service.js';
import { InvitationExpiryCandidates } from './invitation-expiry-candidates.js';
import { ThrottleModule } from '../common/throttle.module.js';
import { InvitationAcceptanceController, UsersController } from './users.controller.js';
@Module({ imports: [AuthModule, AccountsModule, EmailsModule, ThrottleModule], controllers: [UsersController, InvitationAcceptanceController], providers: [UsersService, InvitationExpiryCandidates], exports: [UsersService] })
export class UsersModule {}
