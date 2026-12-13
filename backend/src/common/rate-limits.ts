/** Regra de janela fixa. A chave persistida é o sha256 de `<label>:<sujeito>`; o log registra só `label`. */
export type RateRule = { readonly label: string; readonly maximum: number; readonly windowSeconds: number };

const rule = (label: string, maximum: number, windowSeconds: number): RateRule => ({ label, maximum, windowSeconds });

/** Spec Endurecimento E2: único lugar dos números de rate limit de autenticação e convite. */
export const RATE_LIMITS = {
  loginIp: rule('login:ip', 30, 900),
  loginIpEmail: rule('login:ip-email', 10, 900),
  loginEmail: rule('login:email', 50, 3600),
  registerIp: rule('register:ip', 10, 3600),
  invitationPreviewIp: rule('invitation:preview:ip', 100, 900),
  invitationAcceptIp: rule('invitation:accept:ip', 20, 900),
  /** Spec Endurecimento E3.3: troca de senha, por usuário. Sujeito: userId. */
  passwordChangeUser: rule('user:password-change', 5, 900),
  /** Spec Endurecimento E4.3: pedido de redefinição. Sujeitos: IP e e-mail normalizado. */
  resetRequestIp: rule('reset-request:ip', 10, 3600),
  resetRequestEmail: rule('reset-request:email', 3, 3600),
  /** Spec Endurecimento E4.4: confirmação da redefinição, por IP. */
  resetConfirmIp: rule('reset-confirm:ip', 20, 900),
  /**
   * Spec Endurecimento E5.2-E5.4: envios de código (cadastro e reenvio), por e-mail normalizado.
   * O intervalo também é o `resendAfterSeconds` da resposta. Rótulos diferentes porque a chave é `<rótulo>:<sujeito>`.
   */
  signupSendEmailInterval: rule('signup-send:email-interval', 1, 60),
  signupSendEmailHour: rule('signup-send:email', 5, 3600),
  /** Spec Endurecimento E5.5: confirmações de código, por IP. */
  signupVerifyIp: rule('signup-verify:ip', 30, 900),
  /** Spec Planos e Cobrança 13: checkout e "Pagar agora", por usuário. Sujeito: userId. */
  billingCheckoutUser: rule('billing:checkout:user', 10, 3600),
  billingPayUser: rule('billing:pay:user', 10, 3600),
} as const satisfies Record<string, RateRule>;

/** Spec Endurecimento E2.5: limite por usuário nas rotas caras (pdfkit roda no event loop). */
export const USER_RATE_LIMITS = {
  'report-pdf': rule('user:report-pdf', 20, 600),
  'report-csv': rule('user:report-csv', 60, 600),
  'nfse-preview': rule('user:nfse-preview', 30, 600),
  'nfse-pdf': rule('user:nfse-pdf', 60, 600),
  'xml-export': rule('user:xml-export', 10, 600),
  'proposal-pdf': rule('user:proposal-pdf', 30, 600),
} as const satisfies Record<string, RateRule>;

export type UserLimitedOperation = keyof typeof USER_RATE_LIMITS;
