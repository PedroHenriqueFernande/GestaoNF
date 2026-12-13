// backend/tests/rls/rls-harness.test.ts
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Controller, Get, Injectable, Module, UseGuards, type CanActivate, type ExecutionContext } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { sql } from 'drizzle-orm';
import { DatabaseService } from '../../src/database/database.module.js';
import { SystemDatabaseService } from '../../src/database/system-database.service.js';
import { contextFromRequest } from '../../src/database/tenant-context.interceptor.js';
import { currentContext, runWithContext } from '../../src/database/tenant-context.js';
import { createHttpApp, createTestDatabase, recordAppQueries } from '../helpers/crm-test-env.js';

const USER = randomUUID(), COMPANY = randomUUID();
@Injectable() class FakeCompanyGuard implements CanActivate {
  canActivate(context: ExecutionContext) { Object.assign(context.switchToHttp().getRequest(), { userId: USER, companyId: COMPANY }); return true; }
}
const MANY = Array.from({ length: 51 }, () => randomUUID()).sort();
@Injectable() class FakeScopeGuard implements CanActivate {
  canActivate(context: ExecutionContext) { Object.assign(context.switchToHttp().getRequest(), { userId: USER, companyIds: MANY }); return true; }
}
@Controller('probe') class ProbeController {
  @Get() @UseGuards(FakeCompanyGuard) async withUser() { await new Promise((resolve) => setTimeout(resolve, 5)); return { context: currentContext() ?? null }; }
  @Get('scope') @UseGuards(FakeScopeGuard) scope() { return { companies: currentContext()?.companyIds.length ?? null }; }
  @Get('anon') anon() { return { context: currentContext() ?? null }; }
  // Retorno preguiçoso (thenable): o `then` precisa rodar dentro do contexto. Se este caso falhar, é defeito de caminho de produção e volta ao Arquiteto.
  @Get('lazy') @UseGuards(FakeCompanyGuard) lazy() { return { then: (resolve: (value: unknown) => void) => resolve({ context: currentContext() ?? null }) }; }
}
@Module({ controllers: [ProbeController], providers: [FakeCompanyGuard, FakeScopeGuard] }) class ProbeModule {}

let env: Awaited<ReturnType<typeof createTestDatabase>>;
let app: NestFastifyApplication;
beforeAll(async () => { env = await createTestDatabase('rls_harness'); await env.migrate(); app = await createHttpApp(env.db, ProbeModule); });
afterAll(async () => { await app?.close(); await env?.drop(); });

describe('contexto HTTP (R14, R15)', () => {
  it('deriva dos campos dos guards', () => {
    const a = randomUUID(), b = randomUUID();
    expect(contextFromRequest({ userId: USER, companyIds: [a, b], companyId: a })).toEqual({ kind: 'user', userId: USER, companyIds: [a, b] });
    expect(contextFromRequest({ userId: USER, companyId: a })).toEqual({ kind: 'user', userId: USER, companyIds: [a] });
    expect(contextFromRequest({ userId: USER })).toEqual({ kind: 'user', userId: USER, companyIds: [] });
    expect(contextFromRequest({})).toBeNull();
  });
  it('escopo "all" com mais de 50 empresas: 200 e contexto com todas (50 é limite só do companyIds= do cliente)', async () => {
    const res = await app.inject({ method: 'GET', url: '/probe/scope' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ companies: 51 });
  });
  it('o handler roda com o contexto, também depois de await; rota sem usuário fica sem contexto', async () => {
    expect((await app.inject({ method: 'GET', url: '/probe' })).json()).toEqual({ context: { kind: 'user', userId: USER, companyIds: [COMPANY], accountIds: [] } });
    expect((await app.inject({ method: 'GET', url: '/probe/anon' })).json()).toEqual({ context: null });
    expect((await app.inject({ method: 'GET', url: '/probe/lazy' })).json()).toEqual({ context: { kind: 'user', userId: USER, companyIds: [COMPANY], accountIds: [] } });
  });
});

describe('F4: harness com os papéis de runtime', () => {
  it('DatabaseService é gestaonf_app e SystemDatabaseService é gestaonf_system', async () => {
    const [app_] = await app.get(DatabaseService).db.execute<{ role: string }>(sql`select current_user as role`);
    const [system] = await app.get(SystemDatabaseService).db.execute<{ role: string }>(sql`select current_user as role`);
    expect([app_.role, system.role]).toEqual(['gestaonf_app', 'gestaonf_system']);
  });
  it('recordAppQueries vê o SQL do papel app também com contexto', async () => {
    const recorder = recordAppQueries(env.db);
    try {
      await runWithContext({ kind: 'job', userId: null, companyIds: [COMPANY] }, () => app.get(DatabaseService).db.execute(sql`select 42 as probe_recorder`));
    } finally { recorder.stop(); }
    expect(recorder.queries.map((entry) => entry.query)).toEqual(['select 42 as probe_recorder']);
  });
});
