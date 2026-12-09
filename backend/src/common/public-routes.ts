import { Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { LogController, type FastifyInstance, type FastifyRequest } from 'fastify';
import { baseSecurityHeaders, securityHeadersOptions } from './security-headers.js';

export const PUBLIC_BODY_LIMIT = 64 * 1024;
const knownMethods = new Set(['GET', 'POST', 'HEAD', 'OPTIONS', 'PUT', 'PATCH', 'DELETE']);
const routerLogger = new Logger('PublicRequests');

const publicMethod = (method: string | undefined) => method && knownMethods.has(method) ? method : 'OTHER';

function hasPublicPrefix(url: string | undefined) {
  const path = url?.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, '');
  const segment = path?.match(/^\/([^/?#]+)/)?.[1];
  if (!segment) return false;
  try {
    return decodeURIComponent(segment).split('/')[0] === 'public';
  } catch {
    return false;
  }
}

export function isPublicRequest(request: FastifyRequest) {
  return hasPublicPrefix(request.routeOptions?.url) || hasPublicPrefix(request.url);
}

export function publicRequestRoute(request: FastifyRequest) {
  const registered = request.routeOptions?.url;
  return registered?.startsWith('/public/') ? registered : '/public/*';
}

export function createPublicLogController() {
  return new LogController({ disableRequestLogging: isPublicRequest });
}

/** Não serializa request, headers, erro ou URL. A rota vem do registro estático do Fastify. */
export function registerPublicRequestHandling(fastify: FastifyInstance) {
  fastify.addHook('onRequest', async (request, reply) => {
    if (isPublicRequest(request)) reply.header('Cache-Control', 'no-store');
  });
  fastify.addHook('onResponse', async (request, reply) => {
    if (!isPublicRequest(request)) return;
    request.log.info({
      event: 'public_request_completed', requestId: request.id,
      method: publicMethod(request.method), route: publicRequestRoute(request),
      statusCode: reply.statusCode, durationMs: reply.elapsedTime,
    });
  });
}

/** As rejeições do roteador ocorrem antes de `onRequest` e `onResponse`. */
export const publicRouterOptions = {
  onBadUrl(path: string, request: IncomingMessage, reply: ServerResponse) {
    respondToRouterError(request, reply, 400, 'FST_ERR_BAD_URL', `'${path}' is not a valid url component`, 'Invalid request URL.');
  },
  onMaxParamLength(path: string, request: IncomingMessage, reply: ServerResponse) {
    respondToRouterError(request, reply, 414, 'FST_ERR_MAX_PARAM_LENGTH', `'${path}' is exceeding the max param length`, 'Request URL parameter is too long.');
  },
};

function respondToRouterError(
  request: IncomingMessage, reply: ServerResponse, statusCode: number, code: string, privateMessage: string, publicMessage: string,
) {
  const isPublic = hasPublicPrefix(request.url);
  const body = JSON.stringify({ error: 'Bad Request', code, message: isPublic ? publicMessage : privateMessage, statusCode });
  if (isPublic) {
    reply.setHeader('Cache-Control', 'no-store');
    const started = performance.now();
    const requestId = randomUUID();
    reply.once('finish', () => {
      routerLogger.log({
        event: 'public_request_completed', requestId, method: publicMethod(request.method), route: '/public/*',
        statusCode, durationMs: performance.now() - started,
      });
    });
  }
  reply.writeHead(statusCode, { ...baseSecurityHeaders(securityHeadersOptions()), 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  reply.end(body);
}

/** Registrar antes de `app.init()` ou `listen()` para alcançar as rotas do Nest. */
export function registerPublicRouteLimits(fastify: FastifyInstance) {
  fastify.addHook('onRoute', (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    if (route.url.startsWith('/public/') && methods.includes('POST')) {
      route.bodyLimit = PUBLIC_BODY_LIMIT;
    }
  });
}
