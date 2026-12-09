import { Body, Controller, HttpCode, Inject, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import { parseInput } from '../common/validate.js';
import { RequestThrottleService } from '../common/request-throttle.service.js';
import { RATE_LIMITS } from '../common/rate-limits.js';
import { AccessGuard, type RequestContext } from '../auth/access.guard.js';
import { authResponse } from '../auth/auth-response.js';
import { AuthService } from '../auth/auth.service.js';
import { registerSchema, signupResendSchema, signupVerifySchema } from '../auth/auth.schemas.js';
import { changePasswordSchema, passwordResetConfirmSchema, passwordResetRequestSchema, revokeOthersSchema } from './account-access.schemas.js';
import { PasswordChangeService } from './password-change.service.js';
import { PasswordResetService } from './password-reset.service.js';
import { SIGNUP_CODE_SENT, SignupService } from './signup.service.js';

/**
 * Rotas de conta do próprio usuário. Prefixo `auth` para que o cookie de refresh (path `/auth`) acompanhe.
 * Troca de senha e sessões exigem login; redefinição e cadastro são públicas e começam pelo limite por IP.
 */
@ApiTags('Autenticação')
@Controller('auth')
export class AccountAccessController {
  constructor(
    @Inject(PasswordChangeService) private readonly passwords: PasswordChangeService,
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(PasswordResetService) private readonly resets: PasswordResetService,
    @Inject(SignupService) private readonly signups: SignupService,
    @Inject(RequestThrottleService) private readonly throttle: RequestThrottleService,
  ) {}

  @Post('password')
  @HttpCode(200)
  @UseGuards(AccessGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Troca a senha e encerra as sessões nos outros dispositivos' })
  @ApiBody({ schema: z.toJSONSchema(changePasswordSchema, { io: 'input' }) as Record<string, unknown> })
  async changePassword(@Req() request: RequestContext, @Body() body: unknown, @Res({ passthrough: true }) reply: FastifyReply) {
    const input = parseInput(changePasswordSchema, body);
    const result = await this.passwords.changePassword(request.userId!, request.authVersion!, input);
    return authResponse(result, input.client, reply);
  }

  @Post('sessions/revoke-others')
  @HttpCode(200)
  @UseGuards(AccessGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Encerra as sessões nos outros dispositivos e mantém o atual' })
  @ApiBody({ schema: z.toJSONSchema(revokeOthersSchema, { io: 'input' }) as Record<string, unknown> })
  async revokeOthers(@Req() request: RequestContext, @Body() body: unknown, @Res({ passthrough: true }) reply: FastifyReply) {
    const input = parseInput(revokeOthersSchema, body);
    const result = await this.auth.revokeOtherSessions(request.userId!, request.authVersion!);
    return authResponse(result, input.client, reply);
  }

  @Post('password-reset/request')
  @HttpCode(202)
  @ApiOperation({ summary: 'Pede o link de redefinição de senha; a resposta é a mesma exista ou não a conta' })
  @ApiBody({ schema: z.toJSONSchema(passwordResetRequestSchema, { io: 'input' }) as Record<string, unknown> })
  async requestPasswordReset(@Req() request: RequestContext, @Body() body: unknown) {
    // Spec Endurecimento E4.3: limite por IP antes da validação e de qualquer consulta.
    await this.throttle.consume(RATE_LIMITS.resetRequestIp, request.ip);
    const input = parseInput(passwordResetRequestSchema, body);
    await this.resets.request(input.email);
    return { status: 'REQUESTED' as const };
  }

  @Post('password-reset/confirm')
  @HttpCode(200)
  @ApiOperation({ summary: 'Define a nova senha com o link recebido; não inicia sessão' })
  @ApiBody({ schema: z.toJSONSchema(passwordResetConfirmSchema, { io: 'input' }) as Record<string, unknown> })
  async confirmPasswordReset(@Req() request: RequestContext, @Body() body: unknown) {
    // Spec Endurecimento E4.4: limite por IP antes da validação e do scrypt.
    await this.throttle.consume(RATE_LIMITS.resetConfirmIp, request.ip);
    const input = parseInput(passwordResetConfirmSchema, body);
    return this.resets.confirm(input);
  }

  @Post('register')
  @HttpCode(202)
  @ApiOperation({ summary: 'Inicia o cadastro e envia o código de verificação; a resposta é a mesma exista ou não a conta; devolve o comprovante exigido na confirmação' })
  @ApiBody({ schema: z.toJSONSchema(registerSchema, { io: 'input' }) as Record<string, unknown> })
  async register(@Req() request: RequestContext, @Body() body: unknown) {
    // Spec Endurecimento E5.3: limite por IP antes da validação e do scrypt.
    await this.throttle.consume(RATE_LIMITS.registerIp, request.ip);
    const input = parseInput(registerSchema, body);
    const signupTicket = await this.signups.register(input);
    return { ...SIGNUP_CODE_SENT, signupTicket };
  }

  @Post('register/resend')
  @HttpCode(202)
  @ApiOperation({ summary: 'Reenvia o código de verificação do cadastro; a resposta é sempre a mesma' })
  @ApiBody({ schema: z.toJSONSchema(signupResendSchema, { io: 'input' }) as Record<string, unknown> })
  async resendSignupCode(@Req() request: RequestContext, @Body() body: unknown) {
    // Spec Endurecimento E5.4: o reenvio soma no limite por IP do cadastro.
    await this.throttle.consume(RATE_LIMITS.registerIp, request.ip);
    const input = parseInput(signupResendSchema, body);
    await this.signups.resend(input.email);
    return SIGNUP_CODE_SENT;
  }
  @Post('register/verify')
  @HttpCode(201)
  @ApiOperation({ summary: 'Confirma o código, cria a conta com o e-mail verificado e inicia a sessão' })
  @ApiBody({ schema: z.toJSONSchema(signupVerifySchema, { io: 'input' }) as Record<string, unknown> })
  async verifySignup(@Req() request: RequestContext, @Body() body: unknown, @Res({ passthrough: true }) reply: FastifyReply) {
    // Spec Endurecimento E5.5: limite por IP antes da validação e de qualquer consulta.
    await this.throttle.consume(RATE_LIMITS.signupVerifyIp, request.ip);
    const input = parseInput(signupVerifySchema, body);
    const result = await this.signups.verify(input);
    return authResponse(result, input.client, reply);
  }
}
