/** Texto único de toda ação negada por permissão, na API e na interface. */
export const PERMISSION_DENIED_MESSAGE = 'Você não tem permissão para realizar essa ação.';

/**
 * Exceção aprovada à mensagem única (Spec Configurações D17): cancelar NFS-e com "Cancelar nota cancela venda" ligada
 * exige Excluir venda e Cancelar baixa. Usada pela API e pelo diálogo da nota.
 */
export const NFSE_CANCEL_SALE_PERMISSION_MESSAGE = 'Você não tem permissão para excluir vendas. Com a opção "Cancelar nota cancela venda" ligada, cancelar esta nota também exclui a venda. Para cancelar só a nota, a opção precisa ser desmarcada em Configurações.';

export const PERMISSION_KEYS = [
  'sales.access', 'sales.create', 'sales.edit', 'sales.delete', 'sales.change_price', 'sales.nfse_issue', 'sales.nfse_cancel', 'sales.nfse_edit', 'sales.attachments_view',
  'finance.access', 'finance.receive', 'finance.reverse', 'finance.edit_dates',
  'finance.manual_create', 'finance.manual_settle', 'finance.manual_reverse',
  'crm.access', 'crm.create', 'crm.edit', 'crm.archive', 'crm.assign',
  'agenda.access', 'agenda.manage', 'agenda.settings',
  'proposals.access', 'proposals.manage', 'proposals.change_price', 'proposals.convert', 'proposals.settings',
  'forms.access', 'forms.create', 'forms.edit', 'forms.delete',
  'reports.access', 'reports.export',
  'customers.access', 'customers.create', 'customers.edit', 'customers.deactivate', 'customers.export',
  'services.access', 'services.create', 'services.edit', 'services.edit_price', 'services.deactivate',
  'company.access', 'company.edit', 'company.certificate',
  'fiscal.series', 'fiscal.tax', 'fiscal.xml_export',
  'nero.use',
  'support.assistant',
] as const;
export type PermissionKey = (typeof PERMISSION_KEYS)[number];
export const ALL_PERMISSIONS: readonly PermissionKey[] = PERMISSION_KEYS;

export const ROLE_LABELS = ['OWNER', 'MANAGER', 'COLLABORATOR'] as const;
export type RoleLabel = (typeof ROLE_LABELS)[number];

export type PermissionDefinition = Readonly<{ label: string; requires: readonly PermissionKey[]; description?: string }>;

export const PERMISSIONS: Readonly<Record<PermissionKey, PermissionDefinition>> = {
  'sales.access': { label: 'Acessar Vendas', requires: [] },
  'sales.create': { label: 'Criar vendas', requires: ['sales.access', 'customers.access', 'services.access'] },
  'sales.edit': { label: 'Editar venda', requires: ['sales.create'] },
  'sales.delete': { label: 'Excluir venda', requires: ['sales.access'] },
  'sales.change_price': { label: 'Alterar preço e desconto', requires: ['sales.create'] },
  'sales.nfse_issue': { label: 'Emitir NFS-e', requires: ['sales.access'] },
  'sales.nfse_cancel': { label: 'Cancelar NFS-e', requires: ['sales.access'] },
  'sales.nfse_edit': { label: 'Corrigir NFS-e (substituição)', requires: ['sales.edit'] },
  'sales.attachments_view': { label: 'Ver anexos das vendas', requires: ['sales.access'] },
  'finance.access': { label: 'Acessar Financeiro', requires: [] },
  'finance.receive': { label: 'Dar baixa', requires: ['finance.access'] },
  'finance.reverse': { label: 'Cancelar baixa', requires: ['finance.access'] },
  'finance.edit_dates': { label: 'Alterar data e vencimento', requires: ['finance.access'], description: 'Vale no Financeiro e no Nero.' },
  'finance.manual_create': { label: 'Lançar valores', requires: ['finance.access', 'customers.access'] },
  'finance.manual_settle': { label: 'Baixar lançamentos manuais', requires: ['finance.access'] },
  'finance.manual_reverse': { label: 'Estornar baixas manuais', requires: ['finance.access'] },
  'crm.access': { label: 'Acessar Leads', requires: [] },
  'crm.create': { label: 'Cadastrar leads', requires: ['crm.access'] },
  'crm.edit': { label: 'Alterar leads e negociações', requires: ['crm.access'] },
  'crm.archive': { label: 'Arquivar e restaurar', requires: ['crm.access'] },
  'crm.assign': { label: 'Alterar responsável', requires: ['crm.access'] },
  'agenda.access': { label: 'Acessar Agenda', requires: ['crm.access'] },
  'agenda.manage': { label: 'Gerenciar reuniões', requires: ['agenda.access'] },
  'agenda.settings': { label: 'Configurar Agenda', requires: ['agenda.access'] },
  'proposals.access': { label: 'Acessar Propostas', requires: ['crm.access', 'customers.access', 'services.access'] },
  'proposals.manage': { label: 'Gerenciar propostas', requires: ['proposals.access'] },
  'proposals.change_price': { label: 'Alterar preço e desconto em propostas', requires: ['proposals.manage'] },
  'proposals.convert': { label: 'Converter proposta em venda', requires: ['proposals.access', 'sales.create'] },
  'proposals.settings': { label: 'Configurar Propostas', requires: ['proposals.access'] },
  'forms.access': { label: 'Acessar Formulários', requires: [] },
  'forms.create': { label: 'Criar formulários', requires: ['forms.access'] },
  'forms.edit': { label: 'Alterar formulários', requires: ['forms.access'], description: 'Inclui ativar e desativar' },
  'forms.delete': { label: 'Excluir formulários', requires: ['forms.access'] },
  'reports.access': { label: 'Acessar Relatórios', requires: [] },
  'reports.export': { label: 'Exportar relatórios', requires: ['reports.access'] },
  'customers.access': { label: 'Acessar Clientes', requires: [] },
  'customers.create': { label: 'Cadastrar clientes', requires: ['customers.access'] },
  'customers.edit': { label: 'Alterar clientes', requires: ['customers.access'] },
  'customers.deactivate': { label: 'Desativar clientes', requires: ['customers.access'] },
  'customers.export': { label: 'Exportar clientes', requires: ['customers.access', 'reports.access'] },
  'services.access': { label: 'Acessar Serviços', requires: [] },
  'services.create': { label: 'Cadastrar serviços', requires: ['services.access'] },
  'services.edit': { label: 'Alterar serviços', requires: ['services.access'] },
  'services.edit_price': { label: 'Alterar preço do catálogo', requires: ['services.edit'] },
  'services.deactivate': { label: 'Desativar serviços', requires: ['services.access'] },
  'company.access': { label: 'Acessar cadastro da empresa', requires: [] },
  'company.edit': { label: 'Alterar dados da empresa', requires: ['company.access'] },
  'company.certificate': { label: 'Certificado digital A1', requires: ['company.access'] },
  'fiscal.series': { label: 'Séries e numeração', requires: [] },
  'fiscal.tax': { label: 'Controle de tributação', requires: [] },
  'fiscal.xml_export': { label: 'Envio de XML ao contador', requires: [] },
  'nero.use': { label: 'Usar o Nero (WhatsApp)', requires: [] },
  'support.assistant': { label: 'Usar o assistente com IA', requires: [] },
};

export type PermissionTopicId = 'sales' | 'finance' | 'crm' | 'reports' | 'customers' | 'services' | 'company' | 'fiscal' | 'assistants';
export type PermissionAreaId = PermissionTopicId | 'agenda' | 'proposals' | 'forms';
export type PermissionArea = Readonly<{ id: PermissionAreaId; label: string; keys: readonly PermissionKey[] }>;
export type PermissionTopic = Readonly<{ id: PermissionTopicId; label: string; areas: readonly PermissionArea[] }>;

const byPrefix = (prefix: string) => PERMISSION_KEYS.filter(key => key.startsWith(`${prefix}.`));
const single = (id: PermissionTopicId, label: string): PermissionTopic => ({ id, label, areas: [{ id, label, keys: byPrefix(id) }] });

/** Ordem do editor (Spec 4). Só o CRM tem várias áreas; Nero e assistente de suporte dividem um grupo. */
export const PERMISSION_TOPICS: readonly PermissionTopic[] = [
  single('sales', 'Vendas'),
  single('finance', 'Financeiro'),
  { id: 'crm', label: 'CRM', areas: [
    { id: 'crm', label: 'Leads', keys: byPrefix('crm') },
    { id: 'agenda', label: 'Agenda', keys: byPrefix('agenda') },
    { id: 'proposals', label: 'Propostas', keys: byPrefix('proposals') },
    { id: 'forms', label: 'Formulários', keys: byPrefix('forms') },
  ] },
  single('reports', 'Relatórios'),
  single('customers', 'Clientes'),
  single('services', 'Serviços'),
  single('company', 'Empresa'),
  single('fiscal', 'Fiscal'),
  { id: 'assistants', label: 'Secretário e Suporte', areas: [
    { id: 'assistants', label: 'Secretário e Suporte', keys: [...byPrefix('nero'), ...byPrefix('support')] },
  ] },
];

const KEY_SET: ReadonlySet<string> = new Set(PERMISSION_KEYS);
export const isPermissionKey = (value: unknown): value is PermissionKey => typeof value === 'string' && KEY_SET.has(value);
export const topicKeys = (id: PermissionTopicId): readonly PermissionKey[] =>
  PERMISSION_TOPICS.find(topic => topic.id === id)!.areas.flatMap(area => area.keys);
