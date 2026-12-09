import { z } from 'zod';

/** Regra única da nova senha (Spec Endurecimento E3.3, E4 e E5): cadastro, aceite de convite, troca e redefinição. */
export const newPasswordSchema = z.string().min(12).max(128);
