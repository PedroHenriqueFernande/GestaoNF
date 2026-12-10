// backend/src/database/system-database.service.ts
import { Inject, Injectable, Optional, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import * as schema from '@gestaonf/database/schema';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres, { type Sql } from 'postgres';
import { z } from 'zod';
import { assertRuntimeRole } from './database-boot-check.js';

export const SYSTEM_SQL_CLIENT = Symbol('SYSTEM_SQL_CLIENT');
export const SYSTEM_ROLE = 'gestaonf_system';
const createDb = (client: Sql) => drizzle(client, { schema });
const poolMax = () => z.coerce.number().int().min(1).max(20).parse(process.env.SYSTEM_DATABASE_POOL_MAX || '3');

/**
 * Pool do papel gestaonf_system: varreduras, reservas e integrações técnicas (Spec mestra 3.3).
 * Uso restrito à allowlist de tests/rls/source-rules.test.ts; o processamento de negócio depois do claim roda no pool app.
 */
@Injectable()
export class SystemDatabaseService implements OnModuleInit, OnModuleDestroy {
  private readonly client: Sql;
  private readonly ownsClient: boolean;
  readonly db: ReturnType<typeof createDb>;

  constructor(@Optional() @Inject(SYSTEM_SQL_CLIENT) client?: Sql) {
    this.ownsClient = !client;
    this.client = client ?? postgres(process.env.SYSTEM_DATABASE_URL ?? '', { max: poolMax() });
    this.db = createDb(this.client);
  }
  async onModuleInit() { await assertRuntimeRole(this.client, SYSTEM_ROLE, 'system'); }
  async onModuleDestroy() { if (this.ownsClient) await this.client.end(); }
}
