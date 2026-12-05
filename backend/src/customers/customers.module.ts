import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { CustomersController } from './customers.controller.js';
import { CustomersOverviewController } from './customers-overview.controller.js';
import { CustomersService } from './customers.service.js';

@Module({ imports: [AuthModule], controllers: [CustomersController, CustomersOverviewController], providers: [CustomersService], exports: [CustomersService] })
export class CustomersModule {}
