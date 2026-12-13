/** Dispensas de aviso de cobrança (Spec Planos 12.4): valem por sessão, com memória de reserva quando o storage está bloqueado. */
const PREFIX = 'billing.';
const memory = new Set<string>();
export function isDismissed(key: string): boolean {
  if (memory.has(key)) return true;
  try { return sessionStorage.getItem(key) === '1'; } catch { return false; }
}
export function dismiss(key: string): void {
  memory.add(key);
  try { sessionStorage.setItem(key, '1'); } catch { /* storage bloqueado: a memória mantém a dispensa nesta aba */ }
}
/** Spec 12.4: o logout encerra a sessão de avisos. */
export function clearBillingDismissals(): void {
  memory.clear();
  try { for (const key of Object.keys(sessionStorage)) if (key.startsWith(PREFIX)) sessionStorage.removeItem(key); } catch { /* sem storage */ }
}
