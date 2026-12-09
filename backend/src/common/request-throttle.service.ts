import { HttpException, Inject, Injectable, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { DatabaseService } from '../database/database.module.js';
import { USER_RATE_LIMITS, type RateRule, type UserLimitedOperation } from './rate-limits.js';

const scopeKey = (scope: string) => createHash('sha256').update(scope).digest('hex');

@Injectable()
export class RequestThrottleService {
  private readonly logger = new Logger(RequestThrottleService.name);

  constructor(@Inject(DatabaseService) private readonly database: DatabaseService) {}

  /** Persiste só o hash do escopo. O rótulo fixo identifica o limite sem registrar IP, e-mail ou ID. */
  async check(scope: string, maximum: number, windowSeconds: number, label: string): Promise<void> {
    const key = scopeKey(scope);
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
      this.logger.warn({ event: 'rate_limited', scope: label });
      throw new HttpException({
        statusCode: 429, code: 'RATE_LIMITED', message: 'Muitas tentativas. Aguarde alguns minutos e tente novamente.',
      }, 429);
    }
  }

  /** Consome uma unidade da regra para o sujeito (IP, e-mail, IP+e-mail ou ID). */
  consume(rule: RateRule, subject: string): Promise<void> {
    return this.check(`${rule.label}:${subject}`, rule.maximum, rule.windowSeconds, rule.label);
  }

  /** Zera o contador da regra para o sujeito (ex.: IP+e-mail depois de um login bem-sucedido). */
  async reset(rule: RateRule, subject: string): Promise<void> {
    await this.database.db.execute(sql`delete from public_request_limits where key = ${scopeKey(`${rule.label}:${subject}`)}`);
  }

  consumeForUser(userId: string, operation: UserLimitedOperation): Promise<void> {
    return this.consume(USER_RATE_LIMITS[operation], userId);
  }
}
