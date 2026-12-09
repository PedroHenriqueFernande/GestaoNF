import { createHash, randomBytes } from 'node:crypto';

/** Spec Endurecimento E4.2: só o sha256 em hex de um token opaco é guardado no banco. */
export const hashOpaqueToken = (token: string) => createHash('sha256').update(token).digest('hex');

/** Token opaco em base64url (32 bytes = 43 caracteres) e o hash que vai para o banco. */
export function createOpaqueToken(bytes = 32) {
  const token = randomBytes(bytes).toString('base64url');
  return { token, hash: hashOpaqueToken(token) };
}
