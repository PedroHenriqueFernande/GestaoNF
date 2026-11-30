import { Catch, HttpException, type ArgumentsHost } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { isPublicRequest, publicRequestRoute } from './public-routes.js';

@Catch()
export class PublicRequestExceptionFilter extends BaseExceptionFilter {
  override catch(error: unknown, host: ArgumentsHost) {
    const http = host.switchToHttp();
    const request = http.getRequest<FastifyRequest>();
    if (!isPublicRequest(request)) return super.catch(error, host);

    const reply = http.getResponse<FastifyReply>();
    if (!reply.sent) reply.header('Cache-Control', 'no-store');
    if (error instanceof HttpException && error.getStatus() < 500) return super.catch(error, host);
    if (this.isHttpError(error) && error.statusCode >= 400 && error.statusCode < 500) {
      // O Nest padrão registraria o erro original do parser. Preserva o status com uma mensagem fixa.
      const message = error.statusCode === 413 ? 'Request body is too large.' : 'Invalid request.';
      return super.catch(new HttpException(message, error.statusCode), host);
    }

    request.log.error({ event: 'public_request_failed', requestId: request.id, route: publicRequestRoute(request) });
    if (!reply.sent) reply.code(500).send({ statusCode: 500, message: 'Internal server error' });
  }
}
