import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { EmailsModule } from '../emails/emails.module.js';
import { ThrottleModule } from '../common/throttle.module.js';
import { AccountAccessController } from './account-access.controller.js';
import { PasswordChangeService } from './password-change.service.js';
import { PasswordResetService } from './password-reset.service.js';
import { SignupService } from './signup.service.js';

/** Spec Endurecimento D14: fluxos de conta que enviam e-mail. Fica fora do AuthModule porque o EmailsModule importa o AuthModule. */
@Module({
  imports: [AuthModule, EmailsModule, ThrottleModule],
  controllers: [AccountAccessController],
  providers: [PasswordChangeService, PasswordResetService, SignupService],
})
export class AccountAccessModule {}
