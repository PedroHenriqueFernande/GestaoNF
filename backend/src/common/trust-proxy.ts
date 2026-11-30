import { isIP } from 'node:net';

export function trustProxySetting(value = process.env.TRUST_PROXY): false | string[] {
  const setting = value?.trim().toLowerCase();
  if (!setting || setting === 'false') return false;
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
