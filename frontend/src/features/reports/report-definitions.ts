import { Banknote, CalendarDays, ClipboardList, ReceiptText, TrendingDown, UserMinus, UsersRound, ContactRound } from 'lucide-react';
import { REPORT_PERMISSIONS, reportExportPermission, type PermissionKey } from '@gestaonf/permissions';
import type { Company, ReportType } from '../../api/client';
import { companiesWithPermissions } from '../permissions/usePermissions';

export type ReportDefinition = { type: ReportType; slug: string; title: string; description: string; icon: typeof Banknote; catalog?: boolean; crm?: boolean; rate?: boolean; columns: Array<{ key: string; label: string; format?: 'money' | 'date' | 'instant' | 'status' | 'items' }> };
export const reports: ReportDefinition[] = [
  { type:'closed-services',slug:'servicos-fechados',title:'Serviços fechados',description:'Vendas confirmadas, incluindo os valores recebidos e ainda pendentes.',icon:ReceiptText,columns:[{key:'orderCode',label:'Pedido'},{key:'customerName',label:'Cliente'},{key:'items',label:'Serviços',format:'items'},{key:'soldOn',label:'Data da venda',format:'date'},{key:'userName',label:'Lançado por'},{key:'contractedAmount',label:'Valor contratado',format:'money'}] },
  { type:'service-receipts',slug:'recebimentos',title:'Recebimento de serviços',description:'Valores recebidos e estornos registrados, pela data do recebimento.',icon:Banknote,columns:[{key:'effectiveOn',label:'Data',format:'date'},{key:'orderCode',label:'Pedido'},{key:'customerName',label:'Cliente'},{key:'paycode',label:'Parcela'},{key:'kind',label:'Movimento',format:'status'},{key:'paymentMethod',label:'Forma',format:'status'},{key:'userName',label:'Lançado por'},{key:'signedAmount',label:'Valor',format:'money'}] },
  { type:'lead-entries',slug:'entrada-de-leads',title:'Entrada de leads',description:'Captações e contatos que chegaram ao CRM no período escolhido.',icon:ContactRound,crm:true,columns:[{key:'receivedAt',label:'Entrada',format:'instant'},{key:'contactName',label:'Lead'},{key:'title',label:'Negociação'},{key:'captureKind',label:'Canal',format:'status'},{key:'utmSource',label:'Origem'},{key:'utmCampaign',label:'Campanha'},{key:'serviceName',label:'Serviço de interesse'},{key:'userName',label:'Responsável'}] },
  { type:'customers',slug:'clientes',title:'Clientes',description:'Consulte seus clientes e exporte os cadastros em CSV.',icon:UsersRound,catalog:true,columns:[{key:'name',label:'Cliente'},{key:'kind',label:'Tipo',format:'status'},{key:'taxId',label:'CPF / CNPJ'},{key:'email',label:'E-mail'},{key:'phone',label:'Telefone'},{key:'status',label:'Situação',format:'status'},{key:'createdAt',label:'Cadastro',format:'instant'}] },
  { type:'service-catalog',slug:'catalogo-de-servicos',title:'Catálogo de serviços',description:'Consulte os serviços cadastrados e exporte o catálogo em CSV.',icon:ClipboardList,catalog:true,columns:[{key:'internalCode',label:'Código'},{key:'name',label:'Serviço'},{key:'suggestedUnitPrice',label:'Preço sugerido',format:'money'},{key:'status',label:'Situação',format:'status'},{key:'createdAt',label:'Cadastro',format:'instant'}] },
  { type:'meetings',slug:'reunioes',title:'Reuniões',description:'Reuniões agendadas, realizadas, canceladas e ausências no período.',icon:CalendarDays,columns:[{key:'startsAt',label:'Início',format:'instant'},{key:'contactName',label:'Lead'},{key:'userName',label:'Responsável'},{key:'status',label:'Situação',format:'status'}] },
  { type:'disqualification-rate',slug:'desqualificados',title:'Taxa de desqualificação',description:'Negociações desqualificadas entre as encerradas no período.',icon:UserMinus,crm:true,rate:true,columns:[{key:'decidedAt',label:'Encerramento',format:'instant'},{key:'contactName',label:'Lead'},{key:'title',label:'Negociação'},{key:'reason',label:'Motivo'},{key:'userName',label:'Responsável'},{key:'utmCampaign',label:'Campanha'},{key:'currentStatus',label:'Situação atual',format:'status'}] },
  { type:'loss-rate',slug:'perdidos',title:'Taxa de perda',description:'Negociações perdidas entre as encerradas no período.',icon:TrendingDown,crm:true,rate:true,columns:[{key:'decidedAt',label:'Encerramento',format:'instant'},{key:'contactName',label:'Lead'},{key:'title',label:'Negociação'},{key:'reason',label:'Motivo'},{key:'userName',label:'Responsável'},{key:'utmCampaign',label:'Campanha'},{key:'currentStatus',label:'Situação atual',format:'status'}] },
];
type Can = (key: PermissionKey) => boolean;
/** Relatórios que o usuário pode ver: módulo de origem (Spec 4.8). */
export const visibleReports = (can: Can) => reports.filter((report) => can(REPORT_PERMISSIONS[report.type]));
/** Relatórios que o usuário pode exportar: módulo de origem + exportação do tipo (D18). */
export const exportableReports = (can: Can) => visibleReports(can).filter((report) => can(reportExportPermission(report.type)));
/** Empresas em que o assunto abre: `reports.access` e o módulo de origem, sempre na mesma empresa. */
export const reportEligibleCompanies = (companies: readonly Company[], type: ReportType) =>
  companiesWithPermissions(companies, ['reports.access', REPORT_PERMISSIONS[type]]);
/** Assuntos disponíveis quando alguma empresa reúne as duas permissões. */
export const visibleReportsIn = (companies: readonly Company[]) => reports.filter((report) => reportEligibleCompanies(companies, report.type).length > 0);
/** Validade da preferência do módulo: empresas elegíveis a pelo menos um assunto. */
export const reportPreferenceCompanyIds = (companies: readonly Company[]) =>
  new Set(reports.flatMap((report) => reportEligibleCompanies(companies, report.type).map((company) => company.id)));
export const statusLabels: Record<string,string>={ACTIVE:'Ativo',INACTIVE:'Inativo',SCHEDULED:'Agendada',COMPLETED:'Realizada',CANCELED:'Cancelada',NO_SHOW:'Não compareceu',RECEIPT:'Recebimento',REVERSAL:'Estorno',MANUAL:'Manual',FORM:'Formulário',META_ADS:'Meta Ads',GOOGLE_ADS:'Google Ads',IMPORT:'Importação',NERO:'Nero',API:'Integração',NEW:'Novo',CONTACTING:'Em contato',QUALIFIED:'Qualificado',DISQUALIFIED:'Desqualificado',LOST:'Perdido',WON:'Ganho',PF:'Pessoa física',PJ:'Pessoa jurídica',PIX:'Pix',CASH:'Dinheiro',CREDIT_CARD:'Cartão de crédito',DEBIT_CARD:'Cartão de débito',BOLETO:'Boleto',TRANSFER:'Transferência',OTHER:'Outro'};
export function money(value:unknown) { return new Intl.NumberFormat('pt-BR',{style:'currency',currency:'BRL'}).format(Number(value??0)); }
export function reportDate(value:unknown,timezone:string,instant=false) {
  if(!value) return '-';
  const date=new Date(instant ? String(value) : `${String(value).slice(0,10)}T12:00:00Z`);
  return new Intl.DateTimeFormat('pt-BR',{day:'2-digit',month:'2-digit',year:'numeric',...(instant ? {hour:'2-digit',minute:'2-digit'} : {}),timeZone:instant ? timezone : 'UTC'}).format(date);
}
export function monthPeriod(timezone:string) {
  const today=new Intl.DateTimeFormat('sv-SE',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
  const [year,month]=today.split('-').map(Number);
  const last=new Date(Date.UTC(year,month,0)).getUTCDate();
  return {from:`${today.slice(0,7)}-01`,to:`${today.slice(0,7)}-${last}`};
}
