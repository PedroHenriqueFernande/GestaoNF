import { BadRequestException, ConflictException, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';

/** Erros com código estável do billing (Spec Planos 9). A Etapa 4 acrescenta os do checkout e dos planos. */
export class PlanRequiredException extends ForbiddenException {
  constructor() {
    super({ statusCode: 403, code: 'PLAN_REQUIRED', message: 'Você só tem autorização para cadastrar uma empresa. Caso queira cadastrar mais uma, contrate outro plano.' });
  }
}
export class TaxIdInUseException extends ConflictException {
  constructor() {
    super({ statusCode: 409, code: 'TAX_ID_IN_USE', message: 'Este CNPJ já está vinculado a um plano. Fale com o suporte.' });
  }
}
/** RN-07. */
export class TaxIdLockedException extends ConflictException {
  constructor() {
    super({ statusCode: 409, code: 'TAX_ID_LOCKED', message: 'O CNPJ está vinculado ao plano desta empresa. Para alterá-lo, fale com o suporte.' });
  }
}
/** Spec 9: com vaga, o CNPJ da empresa precisa ser o do plano. */
export class PlanTaxIdMismatchException extends BadRequestException {
  constructor() {
    super({ statusCode: 400, code: 'PLAN_TAX_ID_MISMATCH', message: 'O CNPJ precisa ser o mesmo do plano contratado.' });
  }
}

/** Spec 9: erros do checkout, do "Pagar agora" e dos planos. Mesmo formato { statusCode, code, message }. */
export class PendingLimitException extends ConflictException {
  constructor() { super({ statusCode: 409, code: 'PENDING_LIMIT', message: 'Você já tem planos aguardando pagamento. Conclua ou aguarde o descarte em até 7 dias.' }); }
}
export class CompanyHasPlanException extends ConflictException {
  constructor() { super({ statusCode: 409, code: 'COMPANY_HAS_PLAN', message: 'Esta empresa já tem um plano vigente.' }); }
}
export class IdempotencyConflictException extends ConflictException {
  constructor() { super({ statusCode: 409, code: 'IDEMPOTENCY_CONFLICT', message: 'Esta solicitação já foi usada com outros dados.' }); }
}
export class GatewayUnavailableException extends ServiceUnavailableException {
  constructor() { super({ statusCode: 503, code: 'GATEWAY_UNAVAILABLE', message: 'Não foi possível gerar o Pix agora. Tente novamente em instantes.' }); }
}
export class NothingToPayException extends ConflictException {
  constructor() { super({ statusCode: 409, code: 'NOTHING_TO_PAY', message: 'Não há mensalidade para pagar agora.' }); }
}
export class InvalidTaxIdException extends BadRequestException {
  constructor() { super({ statusCode: 400, code: 'INVALID_TAX_ID', message: 'Informe um CNPJ válido.' }); }
}
/** RN-06a: CPF ou empresa sem documento só contrata por exceção do suporte. */
export class TaxIdSupportOnlyException extends ConflictException {
  constructor() { super({ statusCode: 409, code: 'TAX_ID_SUPPORT_ONLY', message: 'Para contratar o plano desta empresa, fale com a GestãoNF.' }); }
}
export class VersionConflictException extends ConflictException {
  constructor() { super({ statusCode: 409, code: 'VERSION_CONFLICT', message: 'O plano mudou. Atualize a página e tente de novo.' }); }
}
export class CannotUndoException extends ConflictException {
  constructor() { super({ statusCode: 409, code: 'CANNOT_UNDO', message: 'Não é mais possível desfazer o cancelamento.' }); }
}
export class CannotCancelException extends ConflictException {
  constructor() { super({ statusCode: 409, code: 'CANNOT_CANCEL', message: 'Este plano não pode ser cancelado.' }); }
}
/** Spec 16 (E18): com a cobrança desligada o plano de pré-cobrança nasce com CNPJ (billing_end_exemption recusa plano sem documento). */
export class TaxIdRequiredException extends BadRequestException {
  constructor() { super({ statusCode: 400, code: 'TAX_ID_REQUIRED', message: 'Informe o CNPJ da empresa.' }); }
}
/** Spec 16: com BILLING_ENABLED=false, só a oferta e o webhook (inbox) respondem. */
export class BillingDisabledException extends ServiceUnavailableException {
  constructor() { super({ statusCode: 503, code: 'BILLING_DISABLED', message: 'Contratação indisponível no momento. Tente novamente mais tarde.' }); }
}
