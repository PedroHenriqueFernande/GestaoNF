import { Module } from '@nestjs/common';
import { ThrottleModule } from '../common/throttle.module.js';
import { AuthController } from './auth.controller.js';
import { AuthService } from './auth.service.js';
import { AccessGuard, CompanyGuard } from './access.guard.js';
import { CompanyScopeGuard } from './company-scope.guard.js';

@Module({ imports: [ThrottleModule], controllers: [AuthController], providers: [AuthService, AccessGuard, CompanyGuard, CompanyScopeGuard], exports: [AuthService, AccessGuard, CompanyGuard, CompanyScopeGuard] })
export class AuthModule {}
