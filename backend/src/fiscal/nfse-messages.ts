/** Textos fixos da NFS-e (Spec, seção 7). Fonte única para os serviços e os testes. */
export const NFSE_MESSAGES = {
  SERIES_NOT_FOUND: 'Série não encontrada',
  DPS_NUMBER_TAKEN: 'Essa numeração já está preenchida, busque a sequência correta para emitir a nota',
  SEFIN_CONNECTION: 'Não foi possível conectar à SEFIN Nacional. Nada foi emitido. Tente novamente em alguns minutos.',
  SEFIN_CERTIFICATE: 'A SEFIN Nacional recusou o certificado da empresa. Nada foi emitido. Confira se o certificado A1 é o e-CNPJ da empresa e está válido.',
  CANCEL_DEADLINE: 'O prazo definido pelo município para cancelar esta nota terminou. Solicite a análise fiscal do cancelamento no Portal Nacional da NFS-e.',
  SUBSTITUTION_DEADLINE: 'O prazo definido pelo município para substituir esta nota terminou. Solicite a análise fiscal do cancelamento no Portal Nacional da NFS-e.',
  COMPETENCE_2027_UNSUPPORTED: 'Notas com competência a partir de 01/01/2027 ainda não podem ser emitidas: o GestãoNF está se adequando ao IBS/CBS do Simples Nacional.',
  ISS_WITHHOLDING_MUNICIPALITY: 'A SEFIN recusou a retenção do ISS: o município não prevê retenção para este serviço ou este cliente. Nada foi emitido. Revise a Retenção do ISS no controle tributário do serviço e emita de novo.',
  NFSE_COMPANY_LOCKED: 'Nota travada, aguarde.',
  PRODUCTION_UNAVAILABLE: 'Emissão de nota real indisponível no momento. Contate o suporte.',
} as const;
export type NfseMessageCode = keyof typeof NFSE_MESSAGES;

/** Texto fixo na primeira linha; a resposta crua da SEFIN, quando houver, nas linhas seguintes. */
export const withSefinDetail = (code: NfseMessageCode, detail?: string | null) => detail ? `${NFSE_MESSAGES[code]}\n${detail}` : NFSE_MESSAGES[code];
