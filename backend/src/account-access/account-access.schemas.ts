import { z } from 'zod';
import { clientSchema } from '../auth/auth.schemas.js';
import { newPasswordSchema } from '../auth/password-policy.js';

/** Spec Endurecimento E3.3. */
export const changePasswordSchema = z.strictObject({
  currentPassword: z.string().min(1).max(128),
  newPassword: newPasswordSchema,
  client: clientSchema,
});
export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;

/** Spec Endurecimento E3.4. */
export const revokeOthersSchema = z.strictObject({ client: clientSchema });

const emailSchema = z.email().max(254).transform((value) => value.trim().toLowerCase());

/** Spec Endurecimento E4.3. */
export const passwordResetRequestSchema = z.strictObject({ email: emailSchema });

/** Spec Endurecimento E4.4. A regra da nova senha é a única (`newPasswordSchema`). */
export const passwordResetConfirmSchema = z.strictObject({ token: z.string().min(1).max(200), password: newPasswordSchema });
