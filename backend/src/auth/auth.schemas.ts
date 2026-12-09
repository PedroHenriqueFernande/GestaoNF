import { z } from 'zod';
import { newPasswordSchema } from './password-policy.js';

const client = z.enum(['web', 'mobile']);
const email = z.email().max(254).transform((value) => value.trim().toLowerCase());

/** Spec Endurecimento E5.3: o cadastro não emite tokens (a conta nasce no `verify`), por isso não recebe `client`. */
export const registerSchema = z.strictObject({
  name: z.string().trim().min(1).max(200),
  email,
  password: newPasswordSchema,
});

/** Spec Endurecimento E5.4. */
export const signupResendSchema = z.strictObject({ email });

/** Spec Endurecimento E5.5 (C-E5.1): `signupTicket` é o comprovante devolvido pelo `register` (43 caracteres base64url). */
export const signupVerifySchema = z.strictObject({ email, code: z.string().regex(/^\d{6}$/), signupTicket: z.string().regex(/^[A-Za-z0-9_-]{43}$/), client });

export const loginSchema = z.strictObject({
  email,
  password: z.string().min(1).max(128),
  client,
});

export const refreshSchema = z.strictObject({ refreshToken: z.string().optional() });
export type ClientType = z.infer<typeof client>;
export const clientSchema = client;
