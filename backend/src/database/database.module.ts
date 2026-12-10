import { Global, Inject, Injectable, Module, Optional, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import * as schema from '@gestaonf/database/schema';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres, { type Sql } from 'postgres';
import { contextualClient } from './contextual-client.js';
import { assertRuntimeRole } from './database-boot-check.js';
import { SystemDatabaseService } from './system-database.service.js';

export const APP_SQL_CLIENT = Symbol('APP_SQL_CLIENT');
export const APP_ROLE = 'gestaonf_app';
const createDb = (client: Sql) => drizzle(client, { schema });

/** Pool do papel gestaonf_app. Com contexto ativo, cada transação e cada consulta avulsa aplicam o contexto (Spec 00, R11). */
@Injectable()
export class DatabaseService implements OnModuleInit, OnModuleDestroy {
  private readonly client: Sql;
  private readonly ownsClient: boolean;
  readonly db: ReturnType<typeof createDb>;

  constructor(@Optional() @Inject(APP_SQL_CLIENT) client?: Sql) {
    this.ownsClient = !client;
    this.client = client ?? postgres(process.env.DATABASE_URL ?? '', { max: 10 });
    this.db = createDb(contextualClient(this.client));
  }
  async onModuleInit() { await assertRuntimeRole(this.client, APP_ROLE, 'app'); }
  async onModuleDestroy() { if (this.ownsClient) await this.client.end(); }
}

@Global()
@Module({ providers: [DatabaseService, SystemDatabaseService], exports: [DatabaseService, SystemDatabaseService] })
export class DatabaseModule {}
