/**
 * Textos de interface do fluxo Pix. Ficam todos aqui para o Pedro revisar e trocar num só lugar
 * (itens 18 a 23 da lista de decisões do Plan e Spec seção 12.3).
 */
export const PIX_TEXT = {
  generating: 'Gerando o Pix…',
  scan: 'Escaneie o QR Code ou use o Pix copia e cola',
  waiting: 'Aguardando pagamento…',
  expired: 'O Pix expirou.',
  failed: 'Não foi possível gerar o Pix agora. Tente novamente em instantes.',
  refunded: 'Este pagamento foi estornado por duplicidade.',
  renew: 'Gerar novo Pix',
  retry: 'Tentar novamente',
  copyLabel: 'Pix copia e cola',
  copy: 'Copiar código',
  copied: 'Copiado',
  copyFailed: 'Selecione o código e copie manualmente.',
  paid: 'Pagamento confirmado!',
  companyCreated: 'Empresa criada!',
  completeCompany: 'Completar cadastro da empresa',
  qrError: 'Não foi possível desenhar o QR Code. Use o Pix copia e cola.',
  /** N3: cobranças com validade longa mostram a data, sem contagem regressiva. */
  validUntil: (date: string) => `Válido até ${date}`,
  expiresIn: (clock: string) => `Expira em ${clock}`,
  expiresInMinutes: (minutes: number) => `Expira em ${minutes} ${minutes === 1 ? 'minuto' : 'minutos'}`,
  qrAlt: (amount: string) => `QR Code Pix para pagamento de ${amount}`,
} as const;

/** Spec 12.5, /planos. O preço é constante (RN-01); o servidor é quem cobra. */
export const PLANS_TEXT = {
  eyebrow: 'PLANO',
  title: 'Plano GestãoNF',
  price: 'R$ 249',
  priceSuffix: '/mês',
  subtitle: 'Tudo incluso, por empresa',
  items: ['Emissão de NFS-e', 'Portal de Serviços', 'Financeiro', 'Relatórios', 'CRM', 'Nero no WhatsApp', 'Usuários da sua equipe'],
  contract: 'Contratar',
} as const;

/** Spec 12.5, /pagamento (formulário, variante travada e carregamento). */
export const PAYMENT_TEXT = {
  title: 'Pagamento',
  eyebrow: 'CONTRATAÇÃO',
  formTitle: 'Contratar plano',
  taxIdLabel: 'CNPJ',
  tradeNameLabel: 'Nome da empresa',
  help: 'O Pix vale por 1 hora. Ao pagar, você pode autorizar o débito automático das próximas mensalidades no app do seu banco.',
  submit: 'Gerar Pix',
  submitting: 'Gerando…',
  invalidTaxId: 'Informe um CNPJ válido.',
  tradeNameRequired: 'Informe o nome da empresa.',
  tradeNameTooLong: 'Use até 200 caracteres.',
  genericError: 'Não foi possível gerar o Pix agora. Tente novamente em instantes.',
  /** Variante travada (colaborador, todas as empresas LOCKED): sem botões nem formulário. */
  lockedCollaborator: 'O pagamento das empresas da sua conta não foi reconhecido. Fale com o responsável pela conta.',
  loadingPlans: 'Carregando seus planos...',
  plansError: 'Não foi possível carregar seus planos.',
  retry: 'Tentar novamente',
} as const;

/** Spec 12.5, "Meus planos". */
export const MY_PLANS_TEXT = {
  title: 'Meus planos',
  columns: { company: 'Empresa', standing: 'Situação', due: 'Vencimento', mode: 'Forma', actions: 'Ações' },
  noName: 'Empresa sem nome',
  noTaxId: 'Sem CNPJ',
  noDue: 'Sem vencimento',
  empty: 'Você ainda não tem planos.',
  debitDisabledByBank: 'Débito automático desligado pelo banco. O próximo Pix reativa a autorização.',
  pay: 'Pagar agora',
  renewPix: 'Gerar novo Pix',
  cancel: 'Cancelar plano',
  undoCancel: 'Desfazer cancelamento',
  reactivate: 'Contratar novo plano',
  keepPlan: 'Manter plano',
  payDialog: { eyebrow: 'PAGAMENTO', title: 'Pagar mensalidade', description: (company: string) => `Empresa ${company}.` },
  cancelDialog: { eyebrow: 'CANCELAMENTO', title: 'Cancelar plano' },
  cancelConfirm: (company: string, date: string) => `Cancelar o plano da empresa ${company}? O débito automático será desligado agora e o acesso continua até ${date}. Depois disso, a empresa fica disponível só para consulta.`,
  cancelConfirmNow: (company: string) => `Cancelar o plano da empresa ${company}? O débito automático será desligado agora e a empresa fica disponível só para consulta imediatamente.`,
  loadError: 'Não foi possível carregar seus planos.',
  retry: 'Tentar novamente',
} as const;

/** Spec 12.2 e RN-24: avisos de vencimento. */
export const NOTICE_TEXT = {
  contactOwner: 'Fale com o responsável pela conta.',
  upcomingAuto: (due: string) => `Sua mensalidade de ${due} será debitada automaticamente.`,
  upcomingManual: (days: number) => `Seu plano vence em ${days} ${days === 1 ? 'dia' : 'dias'}. Pague via Pix.`,
  dueToday: 'Sua mensalidade vence hoje',
  dueTodayDetail: (subject: string) => `Empresa ${subject}.`,
  overdue: (subject: string, due: string) => `A mensalidade da empresa ${subject} venceu em ${due}. Regularize para evitar o bloqueio.`,
  notRecognized: (subject: string) => `Atenção, o pagamento da empresa ${subject} não foi reconhecido`,
  blockedTomorrow: 'A empresa será bloqueada amanhã.',
  pay: 'Pagar agora',
  understood: 'Entendi',
  closeNotice: 'Fechar aviso',
  modalEyebrow: 'MENSALIDADE',
  regularize: 'Regularizar',
} as const;
