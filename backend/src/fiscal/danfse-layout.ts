/**
 * DANFSe da NT 008 v1.02 (itens 2.2, 2.4, 2.4.5 e Anexo I). Caixas: [altura, largura, esquerda, topo], em cm, a partir da borda
 * da folha A4. As alturas da NT são mínimas. Sem canhoto (opcional, nota 11): Informações Complementares vai até BODY_BOTTOM_CM.
 * Margens: o item 2.2.2 pede 0,15–0,20 cm entre o corpo e a borda, mas a tabela 2.4.5 posiciona os campos a partir de 0,30
 * com corpo de 20,40 (15,62 + 5,09 = 20,71). Prevalece a tabela, mais específica: margem de 0,30 nas quatro laterais.
 */
export type Box = readonly [h: number, w: number, x: number, y: number];
export type DanfseField = { key: string; label: string | null; box: Box; maxChars?: number; shaded?: boolean;
  /** Rótulo em caixa alta e 7 pt, como no Anexo I (campos de identificação e de totais em destaque). */ captionCaps?: boolean };
export type DanfseBlock = { key: string; title: string | null; box: Box; fields: DanfseField[]; captionCaps?: boolean;
  /** Texto do item 2.3 quando o bloco não se aplica (altura mínima 0,32, largura 20,40). */ suppression?: 'NOT_IDENTIFIED' | 'NO_ISSQN' };

export const DANFSE = {
  bodyLeftCm: 0.30, bodyTopCm: 0.30, bodyWidthCm: 20.40, bodyBottomCm: 29.40, suppressedHeightCm: 0.32,
  borderPt: 1, linePt: 0.5, shade: '#f2f2f2' /* cinza 5% */, watermarkColor: '#a6a6a6' /* K35 */, bannerColor: '#ff0000' /* M100/Y100 */,
  blockTitlePt: 7, fieldLabelPt: 6, identificationLabelPt: 7, contentPt: 7, headerTitlePt: 9, municipalityPt: 8, environmentPt: 6, qrNotePt: 6, watermarkPt: 54,
  qrUrl: 'https://www.nfse.gov.br/ConsultaPublica/?tpc=1&chave=',
  headerTitle: 'DANFSe v2.0', headerSubtitle: 'Documento Auxiliar da NFS-e', banner: 'NFS-e SEM VALIDADE JURÍDICA',
  qrNote: 'A autenticidade desta NFS-e pode ser verificada pela leitura deste código QR ou pela consulta da chave de acesso no portal nacional da NFS-e',
  totalsPrefix: 'Totais Aproximados dos Tributos cfe. Lei nº 12.741/2012:', complementaryMax: 2000,
} as const;

export const DANFSE_HEADER = {
  frame: [1.16, 20.40, 0.30, 0.30], logo: [0.85, 4.00, 0.49, 0.44], description: [1.16, 10.19, 5.41, 0.30],
  municipalityFrame: [1.16, 5.09, 15.62, 0.30], municipality: [0.64, 5.09, 15.62, 0.30], generator: [0.24, 5.09, 15.62, 0.97],
  environment: [0.24, 5.09, 15.62, 1.22], identification: [2.84, 20.40, 0.30, 1.48], qr: [1.52, 1.52, 17.48, 1.67], qrNote: [0.68, 4.72, 15.80, 3.36],
} as const satisfies Record<string, Box>;
export const MUNICIPALITY_MAX_CHARS = 37;

const c1 = 0.30, c2 = 5.41, c3 = 10.51, c4 = 15.62, n = 5.09, wide = 10.19, full = 20.40;
const f = (key: string, label: string | null, box: Box, extra: Partial<DanfseField> = {}): DanfseField => ({ key, label, box, ...extra });
/** Rótulos conforme 2.4.2 e Anexo I. Os da identificação (2.1.2) vão em caixa alta, 7 pt (captionCaps). */
const party = (p: string, y1: number, y2: number, y3: number, opts: { im: boolean }): DanfseField[] => [
  f(`${p}.taxId`, 'CNPJ / CPF / NIF', [0.63, n, c2, y1]),
  ...(opts.im ? [f(`${p}.im`, 'Indicador Municipal (Inscrição)', [0.63, n, c3, y1])] : []),
  f(`${p}.phone`, 'Telefone', [0.63, n, c4, y1]),
  f(`${p}.name`, 'Nome / Nome Empresarial', [0.63, wide, c1, y2], { maxChars: 77 }),
  f(`${p}.city`, 'Município / Sigla UF', [0.63, n, c3, y2]),
  f(`${p}.ibgeCep`, 'Código IBGE / CEP', [0.63, n, c4, y2]),
  f(`${p}.address`, 'Endereço', [0.63, wide, c1, y3], { maxChars: 77 }),
  f(`${p}.email`, 'E-mail', [0.63, wide, c3, y3]),
];

export const DANFSE_BLOCKS: DanfseBlock[] = [
  { key: 'identification', title: null, box: DANFSE_HEADER.identification, captionCaps: true, fields: [
    f('accessKey', 'CHAVE DE ACESSO DA NFS-E', [0.77, 15.30, c1, 1.48]),
    f('number', 'NÚMERO DA NFS-E', [0.67, n, c1, 2.27]), f('competence', 'COMPETÊNCIA DA NFS-E', [0.67, n, c2, 2.27]),
    f('processedAt', 'DATA E HORA DA EMISSÃO DA NFS-E', [0.67, n, c3, 2.27]),
    f('dpsNumber', 'NÚMERO DA DPS', [0.67, n, c1, 2.96]), f('dpsSeries', 'SÉRIE DA DPS', [0.67, n, c2, 2.96]),
    f('dpsIssuedAt', 'DATA E HORA DA EMISSÃO DA DPS', [0.67, n, c3, 2.96]),
    f('issuerRole', 'EMITENTE DA NFS-E', [0.67, n, c1, 3.65], { shaded: true }), f('status', 'SITUAÇÃO DA NFS-E', [0.67, n, c2, 3.65], { maxChars: 37 }),
    f('purpose', 'FINALIDADE', [0.67, n, c3, 3.65], { maxChars: 37 }),
  ] },
  { key: 'provider', title: 'PRESTADOR / FORNECEDOR', box: [0.63, n, c1, 4.34], fields: [
    ...party('provider', 4.34, 4.98, 5.62, { im: true }),
    f('provider.simples', 'Simples Nacional na Data de Competência', [0.63, n, c1, 6.28], { maxChars: 37 }),
    f('provider.simplesRegime', 'Regime de Apuração Tributária pelo SN', [0.63, wide, c2, 6.28], { maxChars: 77 }), // Anexo I: coluna 5,41
  ] },
  { key: 'customer', title: 'TOMADOR / ADQUIRENTE', box: [0.63, n, c1, 6.92], suppression: 'NOT_IDENTIFIED', fields: party('customer', 6.92, 7.56, 8.22, { im: true }) },
  { key: 'recipient', title: 'DESTINATÁRIO DA OPERAÇÃO', box: [0.63, n, c1, 8.86], suppression: 'NOT_IDENTIFIED', fields: party('recipient', 8.86, 9.50, 10.16, { im: false }) },
  { key: 'intermediary', title: 'INTERMEDIÁRIO DA OPERAÇÃO', box: [0.63, n, c1, 10.80], suppression: 'NOT_IDENTIFIED', fields: party('intermediary', 10.80, 11.44, 12.09, { im: true }) },
  { key: 'service', title: 'SERVIÇO PRESTADO', box: [0.63, n, c1, 12.74], fields: [
    f('service.taxCode', 'Código de Tributação Nacional / Municipal', [0.63, n, c2, 12.74]),
    f('service.nbs', 'Código da NBS', [0.63, n, c3, 12.74]),
    f('service.place', 'Local da Prestação / Sigla UF / País', [0.63, n, c4, 12.74]),
    f('service.taxCodeDescription', null, [0.38, full, c1, 13.39], { maxChars: 170 }),
    f('service.description', 'Descrição do Serviço', [0.63, full, c1, 13.79], { maxChars: 1300 }),
  ] },
  { key: 'municipal', title: 'TRIBUTAÇÃO MUNICIPAL (ISSQN)', box: [0.63, n, c1, 14.43], suppression: 'NO_ISSQN', fields: [
    f('municipal.taxation', 'Tipo de Tributação do ISSQN', [0.63, n, c2, 14.43]), // NT: Esq. 0,30 (conflito resolvido pelo Anexo I: 5,41)
    f('municipal.incidence', 'Município / Sigla UF / País da Incidência do ISSQN', [0.63, wide, c3, 14.43]), // NT: Esq. 5,41; Anexo I: 10,51
    f('municipal.specialRegime', 'Regime Especial de Tributação do ISSQN', [0.63, n, c1, 15.08]),
    f('municipal.immunity', 'Tipo de Imunidade do ISSQN', [0.63, n, c2, 15.08], { maxChars: 37 }),
    f('municipal.suspension', 'Suspensão da Exigibilidade do ISSQN', [0.63, n, c3, 15.08], { maxChars: 37 }),
    f('municipal.suspensionProcess', 'Número Processo Suspensão', [0.63, n, c4, 15.08]),
    f('municipal.benefit', 'Benefício Municipal', [0.63, n, c1, 15.73]), f('municipal.benefitAmount', 'Cálculo do BM', [0.63, n, c2, 15.73]),
    f('municipal.deductions', 'Total Deduções/Reduções', [0.63, n, c3, 15.73]), f('municipal.unconditionalDiscount', 'Desconto Incondicionado', [0.63, n, c4, 15.73]),
    f('municipal.base', 'BC ISSQN', [0.63, n, c1, 16.37]), f('municipal.rate', 'Alíquota Aplicada', [0.63, n, c2, 16.37]),
    f('municipal.withholding', 'Retenção do ISSQN', [0.63, n, c3, 16.37]), f('municipal.amount', 'ISSQN Apurado', [0.63, n, c4, 16.37]),
  ] },
  { key: 'federal', title: 'TRIBUTAÇÃO FEDERAL (EXCETO CBS)', box: [0.63, n, c1, 17.02], fields: [
    f('federal.irrf', 'IRRF', [0.63, n, c2, 17.02]), f('federal.cp', 'Contribuição Previdenciária - Retida', [0.63, n, c3, 17.02]),
    f('federal.social', 'Contribuições Sociais - Retidas', [0.63, n, c4, 17.02]),
    // Nota 6: linha impressa para competência até 2026, que é todo o escopo atual (D1).
    f('federal.pis', 'PIS - Débito Apuração Própria', [0.63, n, c1, 17.67]), f('federal.cofins', 'COFINS - Débito Apuração Própria', [0.63, n, c2, 17.67]),
    f('federal.socialDescription', 'Descrição Contrib. Sociais - Retidas', [0.63, wide, c3, 17.67]),
  ] },
  { key: 'ibsCbs', title: 'TRIBUTAÇÃO IBS / CBS', box: [0.63, n, c1, 18.32], fields: [
    f('ibsCbs.cst', 'CST / cClassTrib', [0.63, n, c2, 18.32]),
    f('ibsCbs.operation', 'Indicador de Operação / Código IBGE Incidência / Município Incidência / Sigla UF', [0.63, wide, c3, 18.32]),
    f('ibsCbs.exclusions', 'Exclusões e Reduções da Base de Cálculo', [0.63, n, c1, 18.96]), f('ibsCbs.base', 'Base de Cálculo após Exclusões e Reduções', [0.63, n, c2, 18.96]),
    f('ibsCbs.rateReductions', 'Red. Alíquota IBS / Red. Alíquota CBS', [0.63, n, c3, 18.96]), f('ibsCbs.ibsRates', 'Alíquota - IBS UF / IBS Mun', [0.63, n, c4, 18.96]),
    f('ibsCbs.ibsMunEffective', 'Alíq. Efetiva Municipal - IBS', [0.63, n, c1, 19.61]), f('ibsCbs.ibsMunAmount', 'Valor Apurado Municipal - IBS', [0.63, n, c2, 19.61]),
    f('ibsCbs.ibsUfEffective', 'Alíq. Efetiva Estadual - IBS', [0.63, n, c3, 19.61]), f('ibsCbs.ibsUfAmount', 'Valor Apurado Estadual - IBS', [0.63, n, c4, 19.61]),
    f('ibsCbs.ibsTotal', 'Valor Total Apurado - IBS', [0.63, n, c1, 20.26]), f('ibsCbs.cbsRate', 'Alíquota - CBS', [0.63, n, c2, 20.26]),
    f('ibsCbs.cbsEffective', 'Alíquota Efetiva - CBS', [0.63, n, c3, 20.26]), f('ibsCbs.cbsAmount', 'Valor Total Apurado - CBS', [0.63, n, c4, 20.26]),
  ] },
  { key: 'totals', title: 'VALOR TOTAL DA NFS-E', box: [0.67, n, c1, 20.90], fields: [
    f('totals.service', 'VALOR DA OPERAÇÃO / SERVIÇO', [0.67, n, c2, 20.90], { captionCaps: true }), f('totals.unconditionalDiscount', 'Desconto Incondicionado', [0.67, n, c3, 20.90]),
    f('totals.conditionalDiscount', 'Desconto Condicionado', [0.67, n, c4, 20.90]),
    f('totals.withheld', 'Total das Retenções (ISSQN / Federais)', [0.67, n, c1, 21.59]), f('totals.net', 'VALOR LÍQUIDO DA NFS-E', [0.67, n, c2, 21.59], { captionCaps: true }),
    f('totals.ibsCbs', 'Total do IBS/CBS', [0.67, n, c3, 21.59]), f('totals.netPlusIbsCbs', 'VALOR LÍQUIDO DA NFS-E + IBS/CBS', [0.67, n, c4, 21.59], { shaded: true, captionCaps: true }),
  ] },
  { key: 'complementary', title: 'INFORMAÇÕES COMPLEMENTARES', box: [0.39, full, c1, 22.27], fields: [
    // Altura mínima 0,39; sem canhoto, ocupa até bodyBottomCm (item 2.3.3).
    f('complementary', null, [29.40 - 22.68, full, c1, 22.68], { maxChars: 2000 }),
  ] },
];
