/**
 * Janela única de 1 h para responder a uma entrada WAHA: vale para resolver a identidade, processar no Nero e entregar a
 * resposta. Conta do horário original da entrada (o menor entre o do provedor e o do recebimento) e vence quando a idade
 * ALCANÇA a janela (`>=`), a mesma fronteira nos três consumidores.
 */
export const RESPONSE_WINDOW_MS = 60 * 60_000;
export const isWindowElapsed = (originMs: number, nowMs = Date.now()) => nowMs - originMs >= RESPONSE_WINDOW_MS;
/** Uma tentativa sem desfecho vira `UNKNOWN` cinco minutos depois de iniciada. */
export const UNKNOWN_AFTER_MS = 5 * 60_000;
const DEFAULT_DEFER_MS = 15_000;

/** Espera entre verificações de um item adiado por indisponibilidade (15 s; `NERO_WAHA_DEFER_MS` só para ensaios isolados). */
export function wahaDeferMs() {
  const value = Number(process.env.NERO_WAHA_DEFER_MS);
  return process.env.NERO_WAHA_DEFER_MS !== undefined && Number.isFinite(value) ? Math.max(0, value) : DEFAULT_DEFER_MS;
}
