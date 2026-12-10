import { expect } from 'vitest';

/** O Drizzle 0.45 embrulha o erro do driver em `cause`; aqui se lê o código e a mensagem do Postgres. */
export function pgError(error: unknown): { code?: string; message: string } {
  const cause = (error as { cause?: unknown })?.cause ?? error;
  return { code: (cause as { code?: string })?.code, message: cause instanceof Error ? cause.message : String(cause) };
}

export async function expectPgError(promise: Promise<unknown>, code: string, message?: string) {
  const error = await promise.then(() => null, (failure: unknown) => failure);
  expect(error, 'a operação deveria falhar').not.toBeNull();
  const detail = pgError(error);
  expect(detail.code).toBe(code);
  if (message) expect(detail.message).toContain(message);
}
