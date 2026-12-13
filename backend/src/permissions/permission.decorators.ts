import 'reflect-metadata';
import { isPermissionKey, type PermissionKey } from '@gestaonf/permissions';
import type { PermissionPolicy } from './actor.js';

const POLICY_KEY = Symbol('gestaonf:permission-policy');

/** Exatamente uma política por rota (Spec 7.5, item 1): a segunda quebra na carga da classe. */
function declare(policy: PermissionPolicy): MethodDecorator {
  if ('keys' in policy && (policy.keys.length === 0 || !policy.keys.every(isPermissionKey))) {
    throw new Error(`Política com chave inválida: ${policy.keys.join(', ')}`);
  }
  return (_target, propertyKey, descriptor) => {
    const handler = descriptor.value;
    if (typeof handler !== 'function') throw new Error('Políticas de permissão exigem um método');
    if (Reflect.hasOwnMetadata(POLICY_KEY, handler)) throw new Error(`A rota ${String(propertyKey)} declara mais de uma política de permissão`);
    Reflect.defineMetadata(POLICY_KEY, policy, handler);
  };
}

export const RequirePermission = (key: PermissionKey) => declare({ kind: 'all', keys: [key] });
export const RequireAllPermissions = (keys: readonly [PermissionKey, PermissionKey, ...PermissionKey[]]) => declare({ kind: 'all', keys });
export const RequireAnyPermission = (keys: readonly [PermissionKey, PermissionKey, ...PermissionKey[]]) => declare({ kind: 'any', keys });
/** Vínculo ativo basta (Spec 4.13). */
export const AnyMember = () => declare({ kind: 'member' });
/** Só o titular da contratação dona da empresa (Spec 4.11). */
export const AccountOwnerOnly = () => declare({ kind: 'owner' });

export function policyOf(handler: unknown): PermissionPolicy | undefined {
  return typeof handler === 'function' ? Reflect.getOwnMetadata(POLICY_KEY, handler) as PermissionPolicy | undefined : undefined;
}

const DOWNLOAD_KEY = Symbol('gestaonf:download');
const READ_ONLY_SAFE_KEY = Symbol('gestaonf:read-only-safe');

function flag(key: symbol): MethodDecorator {
  return (_target, propertyKey, descriptor) => {
    if (typeof descriptor.value !== 'function') throw new Error(`${String(propertyKey)}: marcação exige um método`);
    Reflect.defineMetadata(key, true, descriptor.value);
  };
}
/** GET que entrega arquivo (PDF, XML, CSV, anexo): negado em empresa só leitura (Spec Planos 11.3). Comente o motivo no uso. */
export const Download = () => flag(DOWNLOAD_KEY);
/** Rota não-GET que só consulta e pode rodar em empresa só leitura. Comente o motivo no uso (Spec Planos 11.3). */
export const ReadOnlySafe = () => flag(READ_ONLY_SAFE_KEY);
export const downloadOf = (handler: unknown) => typeof handler === 'function' && Reflect.getOwnMetadata(DOWNLOAD_KEY, handler) === true;
export const readOnlySafeOf = (handler: unknown) => typeof handler === 'function' && Reflect.getOwnMetadata(READ_ONLY_SAFE_KEY, handler) === true;
