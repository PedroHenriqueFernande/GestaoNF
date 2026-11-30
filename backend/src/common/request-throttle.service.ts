import { HttpException, Inject, Injectable, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { DatabaseService } from '../database/database.module.js';

@Injectable()
export class RequestThrottleService {
  private readonly logger = new Logger(RequestThrottleService.name);

  constructor(@Inject(DatabaseService) private readonly database: DatabaseService) {}

  /** Persiste só o hash do escopo. O rótulo fixo identifica o limite sem registrar o IP. */
  async check(scope: string, maximum: number, windowSeconds: number, label: string): Promise<void> {
    const key = createHash('sha256').update(scope).digest('hex');
    const expired = sql`public_request_limits.started_at <= now() - make_interval(secs => ${windowSeconds}::double precision)`;
    const rows = await this.database.db.execute(sql`
      insert into public_request_limits (key, started_at, count) values (${key}, now(), 1)
      on conflict (key) do update set
        count = case when ${expired} then 1 else public_request_limits.count + 1 end,
        started_at = case when ${expired} then now() else public_request_limits.started_at end
      where ${expired} or public_request_limits.count < ${maximum}
      returning count
    `);
    if (rows.length === 0) {
      this.logger.warn({ event: 'public_rate_limited', scope: label });
      throw new HttpException({
        statusCode: 429, code: 'RATE_LIMITED', message: 'Muitas tentativas. Aguarde alguns minutos e tente novamente.',
      }, 429);
    }
  }
}
