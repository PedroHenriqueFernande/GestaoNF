import { isIP } from 'node:net';
import type { FastifyInstance } from 'fastify';

export const TRUST_PROXY_PRODUCTION_MESSAGE = 'Em produção, defina TRUST_PROXY com os IPs/CIDRs do proxy reverso, ou false se a API recebe conexões diretas.';

export function trustProxySetting(value = process.env.TRUST_PROXY, nodeEnv = process.env.NODE_ENV): false | string[] {
  const setting = value?.trim().toLowerCase();
  if (!setting) {
    if (nodeEnv === 'production') throw new Error(TRUST_PROXY_PRODUCTION_MESSAGE);
    return false;
  }
  if (setting === 'false') return false;
  const addresses = setting.split(',').map((entry) => entry.trim());
  if (addresses.every(validProxyAddress)) return addresses;
  throw new Error('TRUST_PROXY deve conter IPs ou CIDRs explícitos, separados por vírgula, ou ficar vazio.');
}

function validProxyAddress(entry: string): boolean {
  const [address, bits, ...extra] = entry.split('/');
  const version = isIP(address);
  if (version === 0 || address.includes('%') || extra.length) return false;
  return bits === undefined || (/^\d+$/.test(bits) && Number(bits) > 0 && Number(bits) <= (version === 4 ? 32 : 128));
}

type MismatchWarning = { event: 'trust_proxy_mismatch' };

/** Spec Endurecimento E1.1: X-Forwarded-For com o proxy desligado indica limites por IP colapsados. Avisa uma vez por processo, sem o valor. */
export function registerTrustProxyMismatchWarning(
  fastify: FastifyInstance,
  trustProxy: false | string[],
  warn: (payload: MismatchWarning) => void = (payload) => fastify.log.warn(payload),
) {
  if (trustProxy !== false) return;
  let warned = false;
  fastify.addHook('onRequest', async (request) => {
    if (warned || request.headers['x-forwarded-for'] === undefined) return;
    warned = true;
    warn({ event: 'trust_proxy_mismatch' });
  });
}
