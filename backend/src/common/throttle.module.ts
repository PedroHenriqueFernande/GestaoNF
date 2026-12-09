import { Module } from '@nestjs/common';
import { RequestThrottleService } from './request-throttle.service.js';

/** Limitador único (Spec Endurecimento D8). Sem estado próprio: depende só do DatabaseService global. */
@Module({ providers: [RequestThrottleService], exports: [RequestThrottleService] })
export class ThrottleModule {}
