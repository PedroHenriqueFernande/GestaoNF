import type { FinanceLedgerFilters, FinanceLedgerList, FinanceLedgerSummary, FinanceLedgerOverviewList, FinanceLedgerOverviewSummary, ManualEntryInput, ManualEntryResult, ManualInstallment, ManualMovementResult } from './finance-manual.types';
import type { PermissionKey, RoleLabel } from '@gestaonf/permissions';
import type { NfseCancelInput, NfseCancellation, NfseEmission, NfsePreview, NfsePreviewInput, NfseRejectionFeed, NfseRejectionNotice, NfseSaleState, NfseSubstitutionInput } from './nfse.types';
import { clearBillingDismissals } from '../features/billing/billing-dismissals';
const API_URL = (import.meta.env.VITE_API_URL ?? `${window.location.protocol}//${window.location.hostname}:4030`).replace(/\/$/, '');

export type User = { id: string; name: string; email: string; avatarId: string | null; profileVersion: number };
/** Spec Endurecimento E5.3-E5.4: resposta única do cadastro e do reenvio. */
export type SignupCodeSent = { status: 'CODE_SENT'; resendAfterSeconds: number };
/** C-E5.1: o cadastro devolve também o comprovante que a confirmação exige; fica só em memória. */
export type SignupStarted = SignupCodeSent & { signupTicket: string };
export type AvatarUpload = { file: { id: string; status: string }; upload: { url: string; method: 'PUT'; headers: Record<string, string>; expiresAt: string } | null };
export type AvatarCompletion = { file: { id: string; status: string; mimeType: string; width: number; height: number; sizeBytes: number }; expiresAt: string | null };
export type AvatarAccess = { avatarId: string; url: string; expiresAt: string };
/** Spec Planos 9: contratos de GET /companies e /billing/*, iguais ao que billing-views.ts devolve. */
export type NoticeKind = 'UPCOMING_AUTO' | 'UPCOMING_MANUAL' | 'DUE_TODAY_MANUAL' | 'OVERDUE' | 'OVERDUE_LAST_DAY' | 'BLOCKED' | 'CANCELED_READONLY';
export type PlanStanding = 'PENDING' | 'PAID' | 'OVERDUE' | 'BLOCKED' | 'CANCEL_SCHEDULED' | 'CANCELED' | 'EXEMPT';
export type DebitMode = 'AUTOMATIC' | 'MANUAL';
export type CompanyAccess = 'OPERATIONAL' | 'READ_ONLY' | 'LOCKED';
export type CompanyBilling = { planId: string; standing: PlanStanding; standingLabel: string; noticeKind: NoticeKind | null;
  dueDate: string | null; daysUntilDue: number | null; endsAt: string | null; debitMode: DebitMode; payableByMe: boolean };
export type ChargeStatus = 'PROCESSING' | 'AWAITING_PAYMENT' | 'PAID' | 'EXPIRED' | 'FAILED' | 'REFUNDING' | 'REFUNDED';
export type ChargeView = { id: string; planId: string; kind: string; status: ChargeStatus; periodDueDate: string | null; amountCents: number;
  qr: { payload: string; expiresAt: string; countdown: boolean } | null; companyId: string | null };
export type PlanView = { id: string; version: number; companyId: string | null; companyName: string | null; taxId: string | null; standing: PlanStanding;
  standingLabel: string; debitMode: DebitMode; debitModeLabel: string; dueDate: string | null; accessUntilLabel: string | null;
  endsAt: string | null; cancelRequested: boolean; debitDisabledByBank: boolean; openCharge: ChargeView | null;
  noticeKind: NoticeKind | null; daysUntilDue: number | null; actions: { pay: boolean; cancel: boolean; undoCancel: boolean; reactivate: boolean } };
export type CheckoutInput = { taxId: string; tradeName: string } | { companyId: string };
export type Company = { id: string; tradeName: string; accountId: string; logoId: string | null;
  roleLabel: RoleLabel; accountOwner: boolean; permissions: PermissionKey[]; access: CompanyAccess; billing: CompanyBilling | null };
export type CompanyLogoMime = 'image/jpeg' | 'image/png' | 'image/webp';
export type CompanyLogoUpload = { file: { id: string; status: string }; upload: { url: string; method: 'PUT'; headers: Record<string, string>; expiresAt: string } | null };
export type CompanyLogoCompletion = { file: { id: string; status: string; mimeType: string; width: number; height: number; sizeBytes: number; thumbnail: { width: number; height: number; sizeBytes: number } | null }; expiresAt: string | null };
export type CompanyLogoAccess = { companyId: string; logoId: string; url: string; expiresAt: string; expiresInSeconds: number };
export type FiscalCertificate = { id: string; status: 'ACTIVE' | 'EXPIRED'; subjectTaxId: string; fingerprintSha256: string;
  serialNumber: string; subjectSummary: string; issuerSummary: string; notBefore: string; notAfter: string; createdAt: string };
export type Account = { id: string; name: string; status: 'PENDING' | 'ACTIVE' | 'SUSPENDED' | 'CANCELED'; planCode: string; additionalUsersPerCompany: number };
export type UserCapacity = { companyId: string; tradeName: string; status: string; limit: number; occupied: number; reserved: number; available: number; overLimit: number; ownerIncludedSeparately: boolean };
export type AccessInput = { companyIds: string[]; roleLabel: RoleLabel; permissions: PermissionKey[] };
export type ManagedMember = { id: string; type: 'MEMBER'; name: string; email: string; status: 'OWNER' | 'ACTIVE' | 'INACTIVE';
  companies: { companyId: string; companyName: string; status: 'ACTIVE' | 'INACTIVE'; version: number }[];
  accountOwner: boolean; roleLabel: RoleLabel; permissions: PermissionKey[]; version: string };
export type ManagedInvitation = { id: string; type: 'INVITATION'; name: string; email: string; status: 'PENDING' | 'REVOKED' | 'EXPIRED';
  expiresAt: string; version: number; createdAt: string; companies: { id: string; tradeName: string }[];
  delivery: { id: string; sendStatus: string } | null; roleLabel: RoleLabel; permissions: PermissionKey[] };
export type ManagedUser = ManagedMember | ManagedInvitation;
export type ManagedUsersList = { items: ManagedUser[]; total: number };
export type InvitationPreview = { invitationId: string; name: string; accountName: string; email: string; companies: { id: string; tradeName: string }[]; expiresAt: string; nextStep: 'LOGIN' | 'DEFINE_PASSWORD' };
export type CompanyProfile = Company & {
  kind: 'PF' | 'PJ'; legalName: string | null; taxId: string | null; email: string | null; accountingEmail: string | null; phone: string | null;
  street: string | null; number: string | null; complement: string | null; district: string | null;
  postalCode: string | null; cityName: string | null; cityIbgeCode: string | null; stateCode: string | null;
  countryCode: string; municipalRegistration: string | null; cnaeCode: string | null;
  simplesNationalOption: '1' | '2' | '3' | '4' | null;
  simplesTaxationRegime: '1' | '2' | '3' | null; simplesIbsCbsRegime: '1' | '2' | '3' | null; simplesTotalTaxPercent: string | null; fatorRAnnex: 'III' | 'V' | null; caepfCode: string | null;
  nfseEnvironment: 'HOMOLOGATION' | 'PRODUCTION';
  specialTaxRegime: '0' | '1' | '2' | '3' | '4' | '5' | '6' | '9' | null;
  timezone: string; locale: string; status: 'ACTIVE' | 'INACTIVE'; createdAt: string; updatedAt: string;
};
export type CompanyInput = Pick<CompanyProfile, 'tradeName' | 'legalName' | 'taxId' | 'email' | 'accountingEmail' | 'phone' | 'street' | 'number' | 'complement' | 'district' | 'postalCode' | 'cityName' | 'cityIbgeCode' | 'stateCode' | 'countryCode' | 'municipalRegistration' | 'simplesNationalOption'> & Partial<Pick<CompanyProfile, 'simplesIbsCbsRegime' | 'nfseEnvironment' | 'simplesTotalTaxPercent' | 'fatorRAnnex'>>;
export type Customer = {
  id: string;
  companyId: string;
  kind: 'PF' | 'PJ' | null;
  name: string;
  tradeName: string | null;
  taxId: string | null;
  email: string | null;
  phone: string | null;
  notes: string | null;
  status: 'ACTIVE' | 'INACTIVE';
  isSupplier: boolean;
  street: string | null;
  number: string | null;
  complement: string | null;
  district: string | null;
  postalCode: string | null;
  cityName: string | null;
  cityIbgeCode: string | null;
  stateCode: string | null;
  countryCode: string;
  foreignTaxId: string | null;
  noForeignTaxIdReason: '1' | '2' | null;
  foreignPostalCode: string | null;
  foreignStateProvince: string | null;
  createdAt: string;
  updatedAt: string;
};
export type CustomerInput = Pick<Customer, 'name' | 'taxId' | 'email' | 'phone' | 'notes' | 'street' | 'number' | 'complement' | 'district' | 'postalCode' | 'cityName' | 'cityIbgeCode' | 'stateCode' | 'countryCode'> & Partial<Pick<Customer, 'foreignTaxId' | 'noForeignTaxIdReason' | 'foreignPostalCode' | 'foreignStateProvince' | 'isSupplier'>>;
export type CustomerList = { items: Customer[]; total: number; limit: number; offset: number };
export type Service = {
  id: string;
  companyId: string;
  internalCode: string | null;
  name: string;
  description: string | null;
  unitLabel: string;
  suggestedUnitPrice: string | null;
  nationalTaxCode: string | null;
  nbsCode: string | null;
  simplesActivityCode: '07' | '08' | '09' | '10' | '11' | '12' | '13' | '14' | '90' | null;
  status: 'ACTIVE' | 'INACTIVE';
  fiscalClassificationStatus: 'PENDING_NATIONAL_CODE' | 'NATIONAL_CODE_PROVIDED';
  /** Classificação do IBS/CBS (cIndOp e cClassTrib). O CST é derivado pelo servidor; a origem diz se foi automática ou escolhida pelo usuário. */
  operationIndicatorCode: string | null;
  ibsCbsClassCode: string | null;
  ibsCbsCst: string | null;
  ibsCbsSource: 'AUTO' | 'MANUAL' | null;
  createdAt: string;
  updatedAt: string;
};
// unitLabel (unidade comercial) é legado: fora da tela de serviços, a NFS-e não usa; fica para a futura nota de produto.
export type ServiceInput = Pick<Service, 'name' | 'internalCode' | 'description' | 'suggestedUnitPrice' | 'nationalTaxCode' | 'nbsCode'> & Partial<Pick<Service, 'simplesActivityCode' | 'unitLabel' | 'operationIndicatorCode' | 'ibsCbsClassCode'>>;
/** Opção oficial do IBS/CBS para um cTribNac e uma NBS (Spec IBS/CBS 8.2). */
export type IbsCbsCombination = {
  operationIndicatorCode: string; operationIndicatorLabel: string; requiresCustomerAddress: boolean;
  classCode: string; cst: string; classLabel: string;
};
export type IbsCbsOptions = { tablesVersion: string; combinations: IbsCbsCombination[]; unique: boolean };
export type ServiceList = { items: Service[]; total: number; limit: number; offset: number };
export type MunicipalTaxCode = {
  companyId: string;
  serviceId: string;
  municipalityIbgeCode: string;
  municipalTaxCode: string;
  createdAt: string;
  updatedAt: string;
};
export type PaymentMethod = 'PIX' | 'CASH' | 'CREDIT_CARD' | 'DEBIT_CARD' | 'BOLETO' | 'TRANSFER' | 'OTHER';
export type StoredFile = {
  id: string; companyId: string; saleId: string | null; fileName: string; mimeType: 'image/jpeg' | 'image/png' | 'application/pdf'; sizeBytes: number;
  status: 'PENDING' | 'READY' | 'REJECTED' | 'EXPIRED' | 'DELETING' | 'DELETED'; width: number | null; height: number | null; pageCount: number | null; createdAt: string; readyAt: string | null;
};
export type UploadCapabilities = { enabled: boolean; mimeTypes: StoredFile['mimeType'][]; imageMaxBytes: number; pdfMaxBytes: number; maxAttachments: number; uploadTtlSeconds: number };
export type UploadSession = { file: StoredFile; upload: { url: string; method: 'PUT'; headers: Record<string, string>; expiresAt: string } | null };
export type SaleStatus = 'DRAFT' | 'CONFIRMED' | 'CANCELED';
export type FiscalSeries = { id: string; companyId: string; environment: 'HOMOLOGATION' | 'PRODUCTION'; issuerTaxIdSnapshot: string;
  municipalityIbgeCode: string; seriesNumber: number; initialNumber: string; nextNumber: string;
  status: 'ACTIVE' | 'INACTIVE'; isDefault: boolean; version: number; createdAt: string };
export type XmlExportSummary = { period: string; currentPeriod: string; firstYear: number | null; documentCount: number; fileName: string; accountingEmail: { configured: boolean; masked: string | null } };
export type XmlDeliveryStatus = 'QUEUED' | 'SENT' | 'FAILED' | 'EMPTY';
export type XmlDelivery = { id: string; createdAt: string; period: string; recipientMasked: string; trigger: 'MANUAL' | 'AUTOMATIC'; documentCount: number; status: XmlDeliveryStatus; failureCode: string | null };
export type FiscalSeriesAdjustment = { id: string; oldNextNumber: string; newNextNumber: string;
  reason: string; actorName: string; createdAt: string };
export type TaxRates = { issRatePercent: string | null; inssRatePercent: string | null; issWithholdingSuggestion: boolean | null };
export type TaxRevisionInput = TaxRates & { effectiveFrom: string; notes: string | null; simplesTotalTaxPercent: string | null };
export type TaxProfile = { id: string; companyId: string; name: string; scope: 'COMPANY' | 'SERVICE' | 'SERVICE_MUNICIPALITY';
  serviceId: string | null; municipalityIbgeCode: string | null; status: 'ACTIVE' | 'INACTIVE'; isDefault: boolean;
  version: number; revisions: Array<TaxRevisionInput & { id: string; revision: number; createdAt: string }> };
export type TaxSnapshot = TaxRates & { profileId?: string; profileName: string; effectiveFrom: string };
export type TaxPreview = { items: Array<{ serviceId: string; taxProfileId?: string | null; revisionId?: string; snapshot?: TaxSnapshot }>;
  municipalityIbgeCode: string | null; notice: string };
/** Retenção de INSS do item (Spec Anexo IV RN13, RN14): a tela sempre envia os cinco campos, porque o rascunho regrava os itens a cada salvamento. */
export type SaleItemInput = { serviceId: string; taxProfileId?: string | null; quantity: string; unitPrice: string; discountAmount: string; description?: string | null; performedOn?: string | null;
  inssRatePercent?: string | null; inssMaterialsAmount?: string; inssEquipmentAmount?: string; inssHospitalCleaning?: boolean; inssContractItemized?: boolean };
export type SaleInstallmentInput = { paymentMethod: PaymentMethod; amount: string } & ({ dueOn: string; receivedOn?: never } | { receivedOn: string; dueOn?: never });
export type SaleInput = { customerId: string; soldOn: string | null; fiscalSeriesId?: string | null; workOrderNumber?: string | null; notes?: string | null; attachmentIds?: string[]; items: SaleItemInput[]; installments: SaleInstallmentInput[] };
export type ConfirmedSaleInput = Omit<SaleInput, 'soldOn' | 'items' | 'installments'> & { soldOn: string; items: (SaleItemInput & { id?: string })[]; installments: (SaleInstallmentInput & { id?: string })[] };
export type Sale = {
  id: string; companyId: string; orderCode: string; workOrderNumber: string | null; customerId: string;
  customerNameSnapshot: string; customerKindSnapshot: 'PF' | 'PJ' | null; customerTaxIdSnapshot: string | null;
  status: SaleStatus; soldOn: string | null; subtotalAmount: string; discountAmount: string; totalAmount: string;
  notes: string | null; fiscalSeriesId: string | null; version: number; createdAt: string; confirmedAt: string | null; createdByUserId: string;
};
export type SaleListItem = Sale & { createdByUserName: string };
export type SaleMovement = { id: string; kind: 'RECEIPT' | 'REVERSAL'; amount: string; effectiveOn: string; paymentMethod: PaymentMethod | null; reference: string | null; reversesMovementId: string | null; recordedAt: string };
export type SaleInstallment = { id: string; number: number; paycode: string | null; paymentMethod: PaymentMethod;
  amount: string; dueOn: string | null; initialReceivedOn: string | null; receivableId: string | null; paidAmount: string; remainingAmount: string;
  paymentStatus: 'DRAFT' | 'PENDING' | 'PAID' | 'OVERDUE'; movements: SaleMovement[] };
export type SaleItem = { id: string; serviceId: string; position: number; serviceNameSnapshot: string; descriptionSnapshot: string | null;
  quantity: string; unitPrice: string; grossAmount: string; discountAmount: string; totalAmount: string; performedOn: string | null;
  taxProfileRevisionId: string | null; taxSnapshot: TaxSnapshot | null; nationalTaxCodeSnapshot?: string | null;
  inssRatePercentOverride: string | null; inssMaterialsAmount: string; inssEquipmentAmount: string; inssHospitalCleaning: boolean; inssContractItemized: boolean;
  /** Estimativa calculada pelo servidor (INSS e ISS retidos e valor líquido). A tela nunca recalcula. */
  withholdingEstimate: { inssAmount: string; issAmount: string; estimatedNet: string } | null };
export type SaleDetail = Sale & { items: SaleItem[]; installments: SaleInstallment[]; attachments: StoredFile[] | null };
export type SaleList = { items: SaleListItem[]; total: number; limit: number; offset: number };
export type SalesOverview = SaleList & { summary: { amount: string; excludesCanceled: boolean }; companyIds: string[] };
export type CompanyScopeParam = { companies: 'all' } | { companyIds: string };
type Consolidated = { companyIds: string[] };
export type FinanceSettlement = 'ALL' | 'PENDING' | 'PAID';
export type FinanceDateBasis = 'SALE' | 'DUE' | 'RECEIPT';
export type FinanceOverdue = 'ALL' | 'ONLY' | 'EXCLUDE';
export type FinanceFilters = {
  customerId?: string; search?: string; orderCode?: string; paycode?: string; workOrderNumber?: string;
  dateFrom?: string; dateTo?: string; dateBasis: FinanceDateBasis; settlement: FinanceSettlement;
  overdue: FinanceOverdue; paymentMethod?: PaymentMethod;
};
export type FinancePayment = {
  receivableId: string; installmentId: string; number: number; paycode: string; paymentMethod: PaymentMethod;
  originalAmount: string; paidAmount: string; remainingAmount: string; dueOn: string | null;
  initialReceivedOn: string | null; settlement: Exclude<FinanceSettlement, 'ALL'>;
  isOverdue: boolean; matchesFilter: boolean;
};
export type FinanceSale = {
  saleId: string; version: number; orderCode: string; workOrderNumber: string | null; customerId: string;
  customerName: string; soldOn: string; confirmedAt: string; totalAmount: string;
  paidAmount: string; remainingAmount: string; payments: FinancePayment[];
};
export type FinanceMovement = SaleMovement;
export type FinanceDetail = Omit<FinanceSale, 'payments'> & { payments: (FinancePayment & { movements: FinanceMovement[] })[] };
export type FinanceList = { items: FinanceSale[]; nextCursor: string | null; limit: number };
export type FinanceSummary = {
  paymentCount: number; saleCount: number; originalAmount: string; paidAmount: string;
  remainingAmount: string; overdueAmount: string;
};
export type WhatsAppLinkStatus = {
  configured: boolean;
  linked: boolean;
  connection: { displayPhoneNumber: string; environment: string } | null;
  link: { id: string; linkId: string; companyId: string; phoneE164: string | null; verifiedAt: string } | null;
  verifiedNumbers: { id: string; phoneE164: string | null; verifiedAt: string }[];
};
export type WhatsAppUndelivered = { id: string; body: string; createdAt: string; failedAt: string | null }[];
export type WhatsAppLinkChallenge = {
  challengeId: string; expiresAt: string; waLink: string; displayPhoneNumber: string; instruction: string;
};
export type WhatsAppChallengeStatus = {
  id: string; status: 'PENDING' | 'CANDIDATE' | 'CONFIRMED' | 'EXPIRED' | 'CANCELED'; expiresAt: string; candidatePhoneE164: string | null;
};
export type CrmStatus = 'NEW' | 'CONTACTING' | 'QUALIFIED' | 'DISQUALIFIED' | 'LOST' | 'WON';
export type CrmCapture = {
  sourceLabel: string | null; utmSource: string | null; utmMedium: string | null; utmCampaign: string | null;
  utmContent: string | null; utmTerm: string | null;
};
export type CrmLead = {
  id: string; companyId: string; name: string; organizationName: string | null; email: string | null; phone: string | null;
  taxId: string | null; taxIdKind: 'PF' | 'PJ' | null; notes: string | null; assignedUserId: string | null;
  customerId: string | null; version: number; archivedAt: string | null; createdAt: string; updatedAt: string;
};
export type CrmEntry = CrmCapture & {
  id: string; contactId: string; captureKind: 'MANUAL' | 'FORM' | 'META_ADS' | 'GOOGLE_ADS' | 'IMPORT' | 'NERO' | 'API';
  sourceFormReference: string | null; primaryServiceId: string | null;
  formId: string | null; formName: string | null; formDeleted: boolean;
  occurredAt: string; receivedAt: string;
};
export type CrmOpportunity = {
  id: string; companyId: string; contactId: string; pipelineId: string; stageId: string; title: string;
  primaryServiceId: string | null; servicePrice: string | null;
  commercialStatus: CrmStatus; assignedUserId: string | null; reasonCode: string | null; reasonText: string | null;
  closedAt: string | null; lastActivityAt: string; createdAt: string; updatedAt: string; archivedAt: string | null; version: number;
  lead: Pick<CrmLead, 'id' | 'name' | 'organizationName'>; origin: CrmEntry;
};
export type CrmOpportunityRecord = Omit<CrmOpportunity, 'lead' | 'origin' | 'servicePrice'>;
export type CrmOpportunityDetail = Omit<CrmOpportunity, 'lead' | 'origin'> & {
  lead: CrmLead; origin: CrmEntry & { formResponse: FormResponse | null }; stageName: string | null; serviceName: string | null;
};
export type CrmOpportunityList = {
  items: CrmOpportunity[]; total: number; limit: number; offset: number;
  summary: { total: number; knownAmounts: number; servicePriceTotal: string };
};
export type CrmLeadDetail = CrmLead & {
  summary: { opportunities: number; knownAmounts: number; servicePriceTotal: string };
  firstVisibleEntry: CrmEntry | null; visibility: 'COMPANY' | 'ASSIGNED';
};
export type CrmActivity = {
  id: string; contactId: string; opportunityId: string | null; entryId: string | null; kind: string; actorType: string;
  causeReference: string | null;
  note: string | null; changes: Record<string, unknown>; occurredAt: string; recordedAt: string;
};
export type CrmPipeline = {
  id: string; name: string; isDefault: boolean; version: number;
  stages: { id: string; pipelineId: string; name: string; position: number; isEntry: boolean; version: number }[];
};
export type CrmFilters = {
  search?: string; status?: CrmStatus; contactId?: string; pipelineId?: string; stageId?: string; primaryServiceId?: string;
  sourceLabel?: string; utmSource?: string; utmMedium?: string; utmCampaign?: string; formId?: string;
  from?: string; to?: string; periodBy?: 'ENTRY_RECEIVED' | 'CONTACT_CREATED'; includeArchived?: boolean;
};
export type CrmLeadInput = {
  lead: { name: string; organizationName?: string | null; email?: string | null; phone?: string | null; notes?: string | null };
  interest?: { primaryServiceId?: string | null };
  capture?: { sourceLabel?: string | null; utmSource?: string | null; utmMedium?: string | null; utmCampaign?: string | null; utmContent?: string | null; utmTerm?: string | null };
  pipelineId?: string; title?: string;
};
export type CrmCreateResult = { leadId: string; entryId: string; opportunityId: string };
export type FormFieldKind = 'SHORT_TEXT' | 'LONG_TEXT' | 'EMAIL' | 'PHONE' | 'NUMBER' | 'DATE' | 'SELECT' | 'MULTI_SELECT';
export type FormOption = { id: string; label: string };
export type FormSlugReason = 'TAKEN' | 'RESERVED';
export type FormSlugSuggestion = { slug: string; available: true; suggestion: null } | { slug: string; available: false; suggestion: string; reason: FormSlugReason };
export type SystemFormField = { id: 'name' | 'phone' | 'email'; system: true; label: string; required?: true };
export type CustomFormField = { id: string; kind: FormFieldKind; label: string; required: boolean; options?: FormOption[] };
export type FormFieldDef = SystemFormField | CustomFormField;
export type CrmFormStatus = 'ACTIVE' | 'INACTIVE';
export type CrmForm = {
  id: string; companyId: string; name: string; slug: string; publicTitle: string | null; description: string | null;
  fields: FormFieldDef[]; thankYouMessage: string | null; privacyPolicyUrl: string | null; status: CrmFormStatus;
  version: number; createdAt: string; updatedAt: string; deletedAt: string | null;
};
export type CrmFormListItem = Pick<CrmForm, 'id' | 'companyId' | 'name' | 'slug' | 'status' | 'updatedAt' | 'version'> & {
  entryCount: number; lastEntryAt: string | null;
};
export type CrmFormInput = Pick<CrmForm, 'name' | 'publicTitle' | 'description' | 'fields' | 'thankYouMessage' | 'privacyPolicyUrl'> & { slug?: string };
export type FormPreviewContext = { company: { tradeName: string; logoUrl: string | null }; consentText: string; defaultThankYouMessage: string };
export type FormFilterOption = { id: string; companyId: string; name: string; slug: string; deleted: boolean };
export type PublicFormDefinition =
  | { status: 'ACTIVE'; version: number; title: string; description: string | null; fields: FormFieldDef[]; consentText: string; consentVersion: string; privacyPolicyUrl: string | null; thankYouMessage: string; company: FormPreviewContext['company'] }
  | { status: 'INACTIVE'; title: string; company: FormPreviewContext['company'] }
  | { status: 'UNAVAILABLE'; title: string; company: FormPreviewContext['company'] };
export type FormAnswerInput = string | string[] | null;
export type PublicFormSubmission = {
  formVersion: number; answers: Record<string, FormAnswerInput>; consent: true; consentVersion: string; utm: Record<string, string>; website?: string;
};
type FormSnapshotOption = { optionId: string; label: string };
export type FormSnapshotValue = string | FormSnapshotOption | FormSnapshotOption[] | null;
export type FormResponse = {
  formVersion: number; answers: { fieldId: string; label: string; kind: string; value: FormSnapshotValue }[];
  consent: { text: string; acceptedAt: string; privacyPolicyUrl: string | null };
};
export type MeetingStatus = 'SCHEDULED' | 'COMPLETED' | 'CANCELED' | 'NO_SHOW';
export type MeetingParticipant = { kind: 'CONTACT'; contactId: string } | { kind: 'USER'; userId: string } | { kind: 'EXTERNAL'; name: string | null; email: string | null; phone: string | null };
export type Meeting = {
  id: string; companyId: string; contactId: string; opportunityId: string | null; assignedUserId: string;
  startsAt: string; endsAt: string; timezone: string;
  meetingUrl: string | null; status: MeetingStatus;
  outcomeNotes: string | null; nextSteps: string | null; cancellationReason: string | null;
  version: number; createdAt: string; updatedAt: string;
  lead: { id: string; name: string; organizationName: string | null; email?: string | null; phone?: string | null };
  responsible: { id: string; name: string };
};
export type MeetingDetail = Meeting & { opportunity: { id: string; title: string; commercialStatus: CrmStatus } | null; participants: MeetingParticipant[]; reminderMinutes: number[] };
export type MeetingList = { items: Meeting[]; total: number; limit: number; offset: number; summary: { total: number; scheduled: number; completed: number; canceled: number; noShow: number } };
export type MeetingFilters = { from: string; to: string; assignedUserId?: string; contactId?: string; opportunityId?: string; status?: MeetingStatus; search?: string };
export type MeetingCreateInput = { contactId: string; opportunityId?: string | null; assignedUserId?: string; startsAt: string; endsAt: string; timezone: string; meetingUrl?: string | null; participants: MeetingParticipant[]; reminderMinutes?: number[]; allowConflict: boolean };
export type MeetingConflict = Pick<Meeting, 'id' | 'startsAt' | 'endsAt'>;
export type MeetingSettings = { companyId: string; defaultReminderMinutes: number | null; conflictPolicy: 'WARN' | 'ALLOW'; version: number };
export type MeetingNotification = { id: string; meetingId: string; title: string; body: string; createdAt: string; readAt: string | null };
export type ProposalStatus = 'DRAFT' | 'SENT' | 'ACCEPTED' | 'DECLINED' | 'CONVERTED';
export type ProposalItemInput = { serviceId: string; quantity: string; unitPrice: string; description?: string | null; discountType: 'AMOUNT' | 'PERCENT'; discountInput: string };
export type ProposalInput = { opportunityId?: string; customerId?: string; contactId?: string; createOpportunity?: boolean; newCustomer?: Partial<Omit<CustomerInput, 'name'>>; items: ProposalItemInput[] };
export type Proposal = { id: string; companyId: string; proposalNumber: number; proposalCode: string; contactId: string; opportunityId: string; customerId: string; recipientName: string; recipientOrganization: string | null; recipientEmail: string | null; recipientTaxId: string | null; subtotalAmount: string; discountAmount: string; totalAmount: string; status: ProposalStatus; version: number; createdAt: string; updatedAt: string; sentAt: string | null; acceptedAt: string | null; declinedAt: string | null; convertedAt: string | null; declineReason: string | null; contactName?: string; assignedUserId?: string | null };
export type ProposalItem = ProposalItemInput & { id: string; proposalId: string; serviceNameSnapshot: string; descriptionSnapshot: string | null; unitLabelSnapshot: string; grossAmount: string; discountAmount: string; totalAmount: string; position: number };
export type ProposalDetail = Proposal & { items: ProposalItem[]; sale: { id: string; orderCode: string; status: SaleStatus } | null };
export type ProposalResult = { proposalId: string; proposalCode: string; customerId: string; status: Proposal['status']; version: number; totalAmount: string; saleId?: string; orderCode?: string; reviewUrl?: string };
export type ProposalFilters = { search?: string; status?: ProposalStatus | 'ALL'; contactId?: string; customerId?: string; opportunityId?: string; serviceId?: string; from?: string; to?: string };
export type ProposalListItem = Proposal & { hasActiveSale: boolean };
export type ProposalList = { items: ProposalListItem[]; total: number; limit: number; offset: number; summary: { total: number; totalAmount: string; sent: number; accepted: number; converted: number } };
export type ProposalPrefill = { contact?: CrmLead; customer?: Customer | null; customerCandidates?: Pick<Customer, 'id' | 'name' | 'kind' | 'taxId' | 'status'>[]; customerDraft?: { kind: 'PF' | 'PJ' | null; taxId: string | null; email: string | null; phone: string | null }; service?: Service | null; suggestedItems?: ProposalItemInput[]; requiresCustomerDetails?: boolean; requiresServiceSelection?: boolean; opportunities?: CrmOpportunityRecord[]; contacts?: { id: string; name: string }[]; requiresOpportunitySelection?: boolean; requiresOpportunityCreation?: boolean };
export type ProposalEvent = { id: string; eventType: string; actorType: string; reason: string | null; recordedAt: string };
export type ProposalSettings = { companyId: string; proposalSentStageId: string | null; version: number };
export type CompanySettingsValues = { cancelSaleOnNfseCancel: boolean; accountantXmlAutoSend: boolean; crmStatusAutomation: boolean };
/** GET/PATCH /company-settings (Spec Configurações §6). */
export type CompanySettings = { companyId: string; version: number; settings: CompanySettingsValues; canEdit: CompanySettingsValues; context: { accountingEmailConfigured: boolean } };
export type ApiIssue = { path: string; message: string; code?: string };

export class ApiError extends Error {
  constructor(public status: number, message: string, public issues: ApiIssue[] = [], public code?: string, public details?: Record<string, unknown>) {
    super(message);
    this.name = 'ApiError';
  }
}

let refreshPromise: Promise<void> | null = null;

async function readError(response: Response): Promise<ApiError> {
  type ErrorFields = Record<string, unknown> & { code?: string; errors?: ApiIssue[] };
  const data = await response.json().catch(() => null) as (ErrorFields & { message?: string | (ErrorFields & { message?: string }) }) | null;
  const nested = typeof data?.message === 'object' ? data.message : null;
  const message = typeof data?.message === 'string' ? data.message : nested?.message ?? 'Não foi possível concluir a operação.';
  return new ApiError(response.status, message, data?.errors ?? nested?.errors ?? [],
    typeof data?.code === 'string' ? data.code : typeof nested?.code === 'string' ? nested.code : undefined,
    nested ? { ...data, ...nested } : data ?? undefined);
}

// X1: um refresh pendurado seguraria o lock de todas as abas.
const REFRESH_TIMEOUT_MS = 15_000;

/** Spec Endurecimento X1: um refresh por vez entre abas. Quem espera o lock renova com o cookie já rotacionado pela outra aba. */
async function refreshSession(): Promise<void> {
  if (!refreshPromise) {
    const run = () => fetch(`${API_URL}/auth/refresh`, {
      method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: '{}',
      signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
    }).then(async (response) => {
      if (!response.ok) throw await readError(response);
    });
    // Sem Web Locks (navegador antigo ou contexto inseguro), mantém o comportamento anterior: um refresh por aba.
    const exclusive = 'locks' in navigator ? navigator.locks.request('gestaonf-auth-refresh', run) : run();
    refreshPromise = exclusive.finally(() => { refreshPromise = null; });
  }
  return refreshPromise;
}

async function request<T>(path: string, init: RequestInit = {}, options: { retryAuth?: boolean; companyId?: string } = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !(init.body instanceof FormData) && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  if (options.companyId) headers.set('X-Company-Id', options.companyId);
  const execute = () => fetch(`${API_URL}${path}`, { ...init, headers, credentials: 'include' });
  let response: Response;
  try {
    response = await execute();
    if (response.status === 401 && options.retryAuth !== false) {
      try {
        await refreshSession();
      } catch { throw await readError(response); }
      response = await execute();
    }
  } catch (error) {
    if (error instanceof ApiError || init.signal?.aborted) throw error;
    throw new ApiError(0, 'Não foi possível conectar ao sistema. Tente novamente em instantes.');
  }
  if (!response.ok) throw await readError(response);
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

async function publicFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.body) headers.set('Content-Type', 'application/json');
  let response: Response;
  try {
    response = await fetch(`${API_URL}${path}`, { ...init, headers, credentials: 'omit', redirect: 'error' });
  } catch (error) {
    if (init.signal?.aborted) throw error;
    throw new ApiError(0, 'Não foi possível conectar. Tente novamente.');
  }
  if (!response.ok) throw await readError(response);
  return response;
}

async function publicJson<T>(path: string, init: RequestInit): Promise<T> {
  return (await publicFetch(path, init)).json() as Promise<T>;
}

const publicFormPath = (slug: string) => `/public/forms/${encodeURIComponent(slug)}`;
export const publicApi = {
  form: (slug: string, signal?: AbortSignal) => publicJson<PublicFormDefinition>(publicFormPath(slug), { signal }),
  async formLogo(slug: string, signal: AbortSignal) {
    const response = await publicFetch(`${publicFormPath(slug)}/logo`, { signal });
    if (response.headers.get('Content-Type') !== 'image/webp') throw new ApiError(0, 'Logo indisponível.');
    return response.blob();
  },
  submit: (slug: string, body: PublicFormSubmission, key: string) =>
    publicJson<{ status: 'RECEIVED' }>(`${publicFormPath(slug)}/submissions`, {
      method: 'POST', headers: { 'Idempotency-Key': key }, body: JSON.stringify(body),
    }),
};

async function requestBlob(path: string, companyId?: string): Promise<Blob> {
  const execute = () => fetch(`${API_URL}${path}`, { credentials: 'include', headers: companyId ? { 'X-Company-Id': companyId } : {} });
  let response: Response;
  try {
    response = await execute();
    if (response.status === 401) { await refreshSession(); response = await execute(); }
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(0, 'Não foi possível conectar ao sistema. Tente novamente em instantes.');
  }
  if (!response.ok) throw await readError(response);
  return response.blob();
}

const json = (value: unknown) => JSON.stringify(value);

/** Filtros do cadastro de uma só empresa são recusados nas rotas consolidadas. */
function overviewQuery<T extends object>(scope: CompanyScopeParam, filters: T, omitted: readonly (keyof T)[], offset: number, limit: number) {
  const query = new URLSearchParams({ ...scope, offset: String(offset), limit: String(limit) });
  for (const [key, value] of Object.entries(filters)) {
    if (!omitted.includes(key as keyof T) && value !== undefined && value !== '' && value !== false) query.set(key, String(value));
  }
  return query;
}

export type ReportType = 'closed-services' | 'service-receipts' | 'lead-entries' | 'customers' | 'service-catalog' | 'meetings' | 'disqualification-rate' | 'loss-rate';
export type ReportFilters = { from?: string; to?: string; search?: string; customerId?: string; serviceId?: string; assignedUserId?: string; status?: string; captureKind?: string; utmSource?: string; utmCampaign?: string; sourceFormReference?: string; paymentMethod?: string; limit?: number; cursor?: string };
export type ReportResult = { summary: Record<string, number | string | null>; items: Array<Record<string, unknown> & { id: string }>; nextCursor: string | null; generatedAt: string; timezone: string; visibility: 'COMPANY' | 'ASSIGNED' };
function reportQuery(filters: ReportFilters) {
  return new URLSearchParams(Object.entries(filters).filter(([,value]) => value !== undefined && value !== '').map(([key,value]) => [key,String(value)]));
}
/** Consulta consolidada: `timezone` é nulo quando as empresas do resultado têm fusos diferentes e `rowTimezone` acompanha cada instante. */
export type ReportOverviewResult = Omit<ReportResult, 'items' | 'timezone'> & {
  items: Array<Record<string, unknown> & { id: string; rowTimezone?: string }>; timezone: string | null; companyIds: string[]; scopeVersion: string;
};
export type ReportOptionField = 'customerId' | 'serviceId' | 'assignedUserId';
export type ReportOptionItem = { id: string; name: string; companyName?: string };
const reportOverviewQuery = (scope: CompanyScopeParam, filters: ReportFilters, scopeVersion?: string) =>
  new URLSearchParams({ ...scope, ...Object.fromEntries(reportQuery(filters)), ...(scopeVersion ? { scopeVersion } : {}) });

export type SupportActionStatus = 'PENDING' | 'CONFIRMED' | 'CANCELED' | 'EXPIRED' | 'FAILED';
export type SupportActionBlock = { type: 'action'; actionId: string; kind: 'CREATE_CUSTOMER' | 'CREATE_SERVICE'; status: SupportActionStatus;
  summary: { label: string; value: string }[]; expiresAt: string; resultTo?: string; errorMessage?: string };
export type SupportBlock =
  | { type: 'text'; text: string }
  | { type: 'notice'; level: 'info' | 'error'; text: string }
  | { type: 'navigate'; label: string; to: string }
  | { type: 'download'; label: string; url: string; filename: string }
  | SupportActionBlock;
export type SupportMessage = { id: string; role: 'user' | 'assistant'; createdAt: string; blocks: SupportBlock[] };
export type SupportConversation = { conversation: { id: string; messages: SupportMessage[] } | null; aiEnabled: boolean };
export type SupportHelpTopic = { id: string; titulo: string };
export type SupportHelpArticle = SupportHelpTopic & { to: string | null; conteudo: string };

export const api = {
  previewNfse: (companyId: string, saleId: string, input: NfsePreviewInput, key: string) => request<NfsePreview>(`/sales/${saleId}/nfse/preview`, { method: 'POST', headers: { 'Idempotency-Key': key }, body: json(input) }, { companyId }),
  nfsePreviewPdf: (companyId: string, id: string) => requestBlob(`/fiscal/nfse/previews/${id}/pdf`, companyId),
  emitNfse: (companyId: string, saleId: string, previewId: string, key: string) => request<NfseEmission>(`/sales/${saleId}/nfse/emissions`, { method: 'POST', headers: { 'Idempotency-Key': key }, body: json({ previewId }) }, { companyId }),
  nfseEmissions: (companyId: string, saleId: string) => request<NfseEmission[]>(`/sales/${saleId}/nfse/emissions`, {}, { companyId }),
  reconcileNfse: (companyId: string, id: string) => request<NfseEmission>(`/fiscal/nfse/dps/${id}/reconcile`, { method: 'POST' }, { companyId }),
  nfseXml: (companyId: string, id: string) => requestBlob(`/fiscal/nfse/documents/${id}/xml`, companyId),
  /** DANFSe das NFS-e autorizadas da venda, gerado pelo servidor a partir do XML oficial. */
  nfseSalePdf: (companyId: string, saleId: string) => requestBlob(`/sales/${saleId}/nfse/pdf`, companyId),
  nfseState: (companyId: string, saleId: string) => request<NfseSaleState>(`/sales/${saleId}/nfse/state`, {}, { companyId }),
  /** Recusas não vistas pedidas pelo próprio usuário, em todas as empresas dele (sem X-Company-Id). */
  nfseRejections: () => request<NfseRejectionFeed>('/fiscal/nfse/my-rejections'),
  acknowledgeNfseRejection: (kind: NfseRejectionNotice['kind'], id: string) =>
    request<void>(`/fiscal/nfse/my-rejections/${kind === 'EMISSION' ? 'emissions' : 'cancellations'}/${id}/acknowledge`, { method: 'POST' }),
  cancelNfse: (companyId: string, documentId: string, key: string, input: NfseCancelInput) => request<NfseCancellation>(`/fiscal/nfse/documents/${documentId}/cancel`, { method: 'POST', headers: { 'Idempotency-Key': key }, body: json(input) }, { companyId }),
  reconcileNfseCancellation: (companyId: string, eventId: string) => request<NfseCancellation>(`/fiscal/nfse/document-events/${eventId}/reconcile`, { method: 'POST' }, { companyId }),
  openNfseSubstitution: (companyId: string, documentId: string, input: NfseSubstitutionInput) => request<{ documentId: string }>(`/fiscal/nfse/documents/${documentId}/substitution`, { method: 'POST', body: json(input) }, { companyId }),
  discardNfseSubstitution: (companyId: string, documentId: string) => request<void>(`/fiscal/nfse/documents/${documentId}/substitution`, { method: 'DELETE' }, { companyId }),
  xmlExportSummary: (companyId: string, year: number, month: number) => request<XmlExportSummary>(`/fiscal/nfse/xml-export/summary?year=${year}&month=${month}`, {}, { companyId }),
  xmlExport: (companyId: string, year: number, month: number) => requestBlob(`/fiscal/nfse/xml-export?year=${year}&month=${month}`, companyId),
  sendXmlToAccountant: (companyId: string, year: number, month: number, key: string) => request<XmlDelivery>('/fiscal/nfse/xml-deliveries', { method: 'POST', headers: { 'Idempotency-Key': key }, body: json({ year, month }) }, { companyId }),
  xmlDeliveries: (companyId: string) => request<{ items: XmlDelivery[] }>('/fiscal/nfse/xml-deliveries', {}, { companyId }),
  fiscalSeries: (companyId: string, environment?: FiscalSeries['environment']) => request<FiscalSeries[]>(`/fiscal/series${environment ? `?environment=${environment}` : ''}`, {}, { companyId }),
  fiscalSeriesDetail: (companyId: string, id: string) => request<FiscalSeries & { locked: boolean; adjustments: FiscalSeriesAdjustment[] }>(`/fiscal/series/${id}`, {}, { companyId }),
  createFiscalSeries: (companyId: string, input: { environment: FiscalSeries['environment']; seriesNumber: number; nextNumber: string; isDefault: boolean }) =>
    request<FiscalSeries>('/fiscal/series', { method: 'POST', body: json(input) }, { companyId }),
  deleteFiscalSeries: (companyId: string, id: string) => request<void>(`/fiscal/series/${id}`, { method: 'DELETE' }, { companyId }),
  editFiscalSeries: (companyId: string, id: string, input: { expectedVersion: number; seriesNumber?: number; nextNumber?: string }) =>
    request<FiscalSeries>(`/fiscal/series/${id}`, { method: 'PATCH', body: json(input) }, { companyId }),
  taxProfiles: (companyId: string) => request<TaxProfile[]>('/fiscal/tax-profiles', {}, { companyId }),
  createTaxProfile: (companyId: string, input: { name: string; scope: TaxProfile['scope']; serviceId: string | null; municipalityIbgeCode: string | null; isDefault: boolean; revision: TaxRevisionInput }) =>
    request<TaxProfile>('/fiscal/tax-profiles', { method: 'POST', body: json(input) }, { companyId }),
  updateTaxProfile: (companyId: string, id: string, input: { expectedVersion: number; name?: string; status?: TaxProfile['status']; isDefault?: boolean }) =>
    request<TaxProfile>(`/fiscal/tax-profiles/${id}`, { method: 'PATCH', body: json(input) }, { companyId }),
  addTaxRevision: (companyId: string, id: string, input: TaxRevisionInput & { expectedVersion: number }) =>
    request<TaxProfile>(`/fiscal/tax-profiles/${id}/revisions`, { method: 'POST', body: json(input) }, { companyId }),
  previewTax: (companyId: string, input: { items: Array<{ serviceId: string; taxProfileId?: string | null }>; competence: string; municipalityIbgeCode?: string | null }) =>
    request<TaxPreview>('/fiscal/tax-profiles/preview', { method: 'POST', body: json(input) }, { companyId }),
  report: (companyId: string, type: ReportType, filters: ReportFilters) => request<ReportResult>(`/reports/${type}?${reportQuery(filters)}`, {}, { companyId }),
  reportOptions: (companyId: string, field: 'customerId' | 'serviceId' | 'assignedUserId', search = '') => request<{ items: Array<{ id: string; name: string }> }>(`/reports/options?${new URLSearchParams({ field, search, limit: '100' })}`, {}, { companyId }),
  reportCsv: (companyId: string, type: 'customers' | 'service-catalog', filters: ReportFilters) => requestBlob(`/reports/${type}.csv?${reportQuery(filters)}`, companyId),
  reportPdf: (companyId: string, type: ReportType, filters: ReportFilters) => requestBlob(`/reports/${type}/pdf?${reportQuery(filters)}`, companyId),
  reportOverview: (scope: CompanyScopeParam, type: ReportType, filters: ReportFilters) =>
    request<ReportOverviewResult>(`/reports/overview/${type}?${reportOverviewQuery(scope, filters)}`),
  reportOverviewOptions: (scope: CompanyScopeParam, type: ReportType, field: ReportOptionField, search = '') =>
    request<{ items: ReportOptionItem[]; companyIds: string[] }>(`/reports/overview/${type}/options?${new URLSearchParams({ ...scope, field, search, limit: '100' })}`),
  reportOverviewCsv: (scope: CompanyScopeParam, type: 'customers' | 'service-catalog', filters: ReportFilters, scopeVersion: string) =>
    requestBlob(`/reports/overview/${type}/csv?${reportOverviewQuery(scope, filters, scopeVersion)}`),
  reportOverviewPdf: (scope: CompanyScopeParam, type: ReportType, filters: ReportFilters, scopeVersion: string) =>
    requestBlob(`/reports/overview/${type}/pdf?${reportOverviewQuery(scope, filters, scopeVersion)}`),
  supportConversation: (companyId: string) => request<SupportConversation>('/support/conversation', {}, { companyId }),
  supportSend: (companyId: string, text: string) => request<{ messages: SupportMessage[] }>('/support/conversation/messages', { method: 'POST', body: json({ text }) }, { companyId }),
  supportReset: (companyId: string) => request<void>('/support/conversation/reset', { method: 'POST' }, { companyId }),
  supportConfirm: (companyId: string, id: string) => request<{ block: SupportActionBlock }>(`/support/actions/${id}/confirm`, { method: 'POST' }, { companyId }),
  supportCancel: (companyId: string, id: string) => request<{ block: SupportActionBlock }>(`/support/actions/${id}/cancel`, { method: 'POST' }, { companyId }),
  supportHelpList: (companyId: string) => request<SupportHelpTopic[]>('/support/help', {}, { companyId }),
  supportHelp: (companyId: string, id: string) => request<SupportHelpArticle>(`/support/help/${encodeURIComponent(id)}`, {}, { companyId }),
  /** Ajuda estática sem empresa: só catálogo e artigos, nunca conversa nem ação. */
  supportGeneralHelpList: () => request<SupportHelpTopic[]>('/support/general-help'),
  supportGeneralHelp: (id: string) => request<SupportHelpArticle>(`/support/general-help/${encodeURIComponent(id)}`),
  supportDownload: (companyId: string, url: string) => requestBlob(url, companyId),
  fileCapabilities: (companyId: string) => request<UploadCapabilities>('/files/capabilities', {}, { companyId }),
  beginFileUpload: (companyId: string, input: { fileName: string; mimeType: StoredFile['mimeType']; sizeBytes: number }, key: string) => request<UploadSession>('/files/uploads', { method: 'POST', headers: { 'Idempotency-Key': key }, body: json(input) }, { companyId }),
  completeFileUpload: (companyId: string, id: string) => request<StoredFile>(`/files/${id}/complete`, { method: 'POST', body: '{}' }, { companyId }),
  fileAccess: (companyId: string, id: string) => request<{ url: string; expiresAt: string; fileName: string }>(`/files/${id}/access?disposition=attachment`, {}, { companyId }),
  removeFile: (companyId: string, id: string) => request<void>(`/files/${id}`, { method: 'DELETE' }, { companyId }),
  me: () => request<User>('/auth/me'),
  beginAvatarUpload: (input: { mimeType: 'image/jpeg' | 'image/png' | 'image/webp'; sizeBytes: number }, key: string) => request<AvatarUpload>('/profile/avatar/uploads', { method: 'POST', headers: { 'Idempotency-Key': key }, body: json(input) }),
  completeAvatarUpload: (id: string) => request<AvatarCompletion>(`/profile/avatar/uploads/${id}/complete`, { method: 'POST', body: '{}' }),
  updateProfile: (input: { expectedVersion: number; name?: string; avatarId?: string | null }) => request<User>('/profile/me', { method: 'PATCH', body: json(input) }),
  avatarAccess: () => request<AvatarAccess>('/profile/avatar/access'),
  login: (email: string, password: string) => request('/auth/login', { method: 'POST', body: json({ email, password, client: 'web' }) }, { retryAuth: false }),
  /** Spec Endurecimento E5.3: 202 igual para e-mail novo e existente; a conta só nasce no `verifySignup`. */
  register: (name: string, email: string, password: string) => request<SignupStarted>('/auth/register', { method: 'POST', body: json({ name, email, password }) }, { retryAuth: false }),
  /** Spec Endurecimento E5.4. */
  resendSignupCode: (email: string) => request<SignupCodeSent>('/auth/register/resend', { method: 'POST', body: json({ email }) }, { retryAuth: false }),
  /** Spec Endurecimento E5.5: cria a conta e inicia a sessão por cookie. */
  verifySignup: (email: string, code: string, signupTicket: string) => request<{ user: User; expiresIn: number }>('/auth/register/verify', { method: 'POST', body: json({ email, code, signupTicket, client: 'web' }) }, { retryAuth: false }),
  logout: () => request<void>('/auth/logout', { method: 'POST', body: '{}' }, { retryAuth: false }).finally(clearBillingDismissals),
  /** Spec Endurecimento E3.3. 400 com `code` para erros de campo; os cookies novos chegam na resposta. */
  changePassword: (currentPassword: string, newPassword: string) => request<{ status: 'PASSWORD_CHANGED' }>('/auth/password', { method: 'POST', body: json({ currentPassword, newPassword, client: 'web' }) }),
  /** Spec Endurecimento E3.4. */
  revokeOtherSessions: () => request<{ status: 'SESSIONS_REVOKED' }>('/auth/sessions/revoke-others', { method: 'POST', body: json({ client: 'web' }) }),
  /** Spec Endurecimento E4.3: 202 igual para qualquer e-mail. */
  requestPasswordReset: (email: string) => request<{ status: 'REQUESTED' }>('/auth/password-reset/request', { method: 'POST', body: json({ email }) }, { retryAuth: false }),
  /** Spec Endurecimento E4.4: define a senha nova; não inicia sessão. */
  confirmPasswordReset: (token: string, password: string) => request<{ status: 'PASSWORD_RESET' }>('/auth/password-reset/confirm', { method: 'POST', body: json({ token, password }) }, { retryAuth: false }),
  accounts: () => request<Account[]>('/accounts'),
  managedUsers: (accountId: string, search: string, offset = 0, limit = 25) => request<ManagedUsersList>(`/accounts/${accountId}/users?${new URLSearchParams({ search, offset: String(offset), limit: String(limit) })}`),
  userCapacity: (accountId: string) => request<UserCapacity[]>(`/accounts/${accountId}/users/capacity`),
  inviteUser: (accountId: string, input: { name: string; email: string } & AccessInput, key: string) => request<ManagedInvitation>(`/accounts/${accountId}/user-invitations`, { method: 'POST', headers: { 'Idempotency-Key': key }, body: json(input) }),
  resendInvitation: (accountId: string, invitationId: string, version: number, key: string) => request<ManagedInvitation>(`/accounts/${accountId}/user-invitations/${invitationId}/resend`, { method: 'POST', headers: { 'Idempotency-Key': key }, body: json({ version }) }),
  updateInvitationAccess: (accountId: string, invitationId: string, input: AccessInput & { version: number; name?: string }, key: string) =>
    request<ManagedInvitation>(`/accounts/${accountId}/user-invitations/${invitationId}/access`, { method: 'PATCH', headers: { 'Idempotency-Key': key }, body: json(input) }),
  revokeInvitation: (accountId: string, invitationId: string, version: number, key: string) => request<ManagedInvitation>(`/accounts/${accountId}/user-invitations/${invitationId}/revoke`, { method: 'POST', headers: { 'Idempotency-Key': key }, body: json({ version }) }),
  updateMemberAccess: (accountId: string, userId: string, input: AccessInput & { version: string }, key: string) =>
    request<{ userId: string; version: string }>(`/accounts/${accountId}/users/${userId}/access`, { method: 'PUT', headers: { 'Idempotency-Key': key }, body: json(input) }),
  previewInvitation: (token: string) => request<InvitationPreview>('/user-invitations/preview', { method: 'POST', body: json({ token }) }, { retryAuth: false }),
  acceptNewInvitation: (token: string, password: string, passwordConfirmation: string) => request<{ user: User }>('/user-invitations/accept-new', { method: 'POST', body: json({ token, password, passwordConfirmation, client: 'web' }) }, { retryAuth: false }),
  acceptExistingInvitation: (token: string) => request<{ accepted: boolean }>('/user-invitations/accept-existing', { method: 'POST', body: json({ token }) }),
  companies: () => request<Company[]>('/companies'),
  billingPlans: () => request<PlanView[]>('/billing/plans'),
  billingCharge: (id: string) => request<ChargeView>(`/billing/charges/${id}`),
  billingCheckout: (input: CheckoutInput, key: string) => request<ChargeView>('/billing/checkout', { method: 'POST', headers: { 'Idempotency-Key': key }, body: json(input) }),
  billingPay: (planId: string, key: string) => request<ChargeView>(`/billing/plans/${planId}/pay`, { method: 'POST', headers: { 'Idempotency-Key': key }, body: '{}' }),
  billingCancel: (planId: string, expectedVersion: number) => request<PlanView>(`/billing/plans/${planId}/cancel`, { method: 'POST', body: json({ expectedVersion }) }),
  billingUndoCancel: (planId: string, expectedVersion: number) => request<PlanView>(`/billing/plans/${planId}/undo-cancel`, { method: 'POST', body: json({ expectedVersion }) }),
  company: (companyId: string) => request<CompanyProfile>('/companies/current', {}, { companyId }),
  createCompany: (input: CompanyInput) => request<CompanyProfile>('/companies', { method: 'POST', body: json(input) }),
  updateCompany: (companyId: string, input: Partial<CompanyInput>) => request<CompanyProfile>('/companies/current', { method: 'PATCH', body: json(input) }, { companyId }),
  beginCompanyLogoUpload: (companyId: string, input: { mimeType: CompanyLogoMime; sizeBytes: number }, key: string) => request<CompanyLogoUpload>('/companies/current/logo/uploads', { method: 'POST', headers: { 'Idempotency-Key': key }, body: json(input) }, { companyId }),
  completeCompanyLogoUpload: (companyId: string, id: string) => request<CompanyLogoCompletion>(`/companies/current/logo/uploads/${id}/complete`, { method: 'POST', body: '{}' }, { companyId }),
  setCompanyLogo: (companyId: string, logoId: string | null) => request<CompanyProfile>('/companies/current/logo', { method: 'PUT', body: json({ logoId }) }, { companyId }),
  companyLogosAccess: () => request<{ items: CompanyLogoAccess[] }>('/companies/logos/access'),
  fiscalCertificate: (companyId: string) => request<FiscalCertificate | null>('/fiscal/certificate', {}, { companyId }),
  uploadFiscalCertificate: (companyId: string, file: File, passphrase: string) => {
    const body = new FormData(); body.append('file', file); body.append('passphrase', passphrase);
    return request<FiscalCertificate>('/fiscal/certificate', { method: 'POST', body }, { companyId });
  },
  disableFiscalCertificate: (companyId: string) => request<{ disabled: true }>('/fiscal/certificate', { method: 'DELETE' }, { companyId }),
  customers: (companyId: string, params: { search: string; status: 'ACTIVE' | 'INACTIVE' | 'ALL'; page: number; limit: number }, signal?: AbortSignal) => {
    const query = new URLSearchParams({ status: params.status, offset: String(params.page * params.limit), limit: String(params.limit) });
    if (params.search) query.set('search', params.search);
    return request<CustomerList>(`/customers?${query}`, { signal }, { companyId });
  },
  customer: (companyId: string, id: string) => request<Customer>(`/customers/${id}`, {}, { companyId }),
  customersOverview: (scope: CompanyScopeParam, params: { search: string; status: 'ACTIVE' | 'INACTIVE' | 'ALL'; page: number; limit: number }) =>
    request<CustomerList & Consolidated>(`/customers/overview?${overviewQuery(scope, params, ['page', 'limit'], params.page * params.limit, params.limit)}`),
  createCustomer: (companyId: string, input: CustomerInput) => request<Customer>('/customers', { method: 'POST', body: json(input) }, { companyId }),
  updateCustomer: (companyId: string, id: string, input: Partial<CustomerInput> | { status: 'ACTIVE' }) => request<Customer>(`/customers/${id}`, { method: 'PATCH', body: json(input) }, { companyId }),
  inactivateCustomer: (companyId: string, id: string) => request<void>(`/customers/${id}`, { method: 'DELETE' }, { companyId }),
  services: (companyId: string, params: { search: string; status: 'ACTIVE' | 'INACTIVE'; page: number; limit: number }) => {
    const query = new URLSearchParams({ status: params.status, offset: String(params.page * params.limit), limit: String(params.limit) });
    if (params.search) query.set('search', params.search);
    return request<ServiceList>(`/services?${query}`, {}, { companyId });
  },
  createService: (companyId: string, input: ServiceInput) => request<Service>('/services', { method: 'POST', body: json(input) }, { companyId }),
  servicesOverview: (scope: CompanyScopeParam, params: { search: string; status: 'ACTIVE' | 'INACTIVE'; page: number; limit: number }) =>
    request<ServiceList & Consolidated>(`/services/overview?${overviewQuery(scope, params, ['page', 'limit'], params.page * params.limit, params.limit)}`),
  updateService: (companyId: string, id: string, input: Partial<ServiceInput> | { status: 'ACTIVE' }) => request<Service>(`/services/${id}`, { method: 'PATCH', body: json(input) }, { companyId }),
  ibsCbsOptions: (companyId: string, nationalTaxCode: string, nbsCode: string) =>
    request<IbsCbsOptions>(`/fiscal/ibs-cbs/options?${new URLSearchParams({ nationalTaxCode, nbsCode })}`, {}, { companyId }),
  inactivateService: (companyId: string, id: string) => request<void>(`/services/${id}`, { method: 'DELETE' }, { companyId }),
  municipalTaxCodes: (companyId: string, serviceId: string) => request<MunicipalTaxCode[]>(`/services/${serviceId}/municipal-tax-codes`, {}, { companyId }),
  upsertMunicipalTaxCode: (companyId: string, serviceId: string, municipalityIbgeCode: string, municipalTaxCode: string) =>
    request<MunicipalTaxCode>(`/services/${serviceId}/municipal-tax-codes/${municipalityIbgeCode}`, { method: 'PUT', body: json({ municipalTaxCode }) }, { companyId }),
  removeMunicipalTaxCode: (companyId: string, serviceId: string, municipalityIbgeCode: string) =>
    request<void>(`/services/${serviceId}/municipal-tax-codes/${municipalityIbgeCode}`, { method: 'DELETE' }, { companyId }),
  sales: (companyId: string, params: { search: string; status: SaleStatus | 'ALL'; page: number; limit: number }) => {
    const query = new URLSearchParams({ status: params.status, offset: String(params.page * params.limit), limit: String(params.limit) });
    if (params.search) query.set('search', params.search);
    return request<SaleList>(`/sales?${query}`, {}, { companyId });
  },
  salesOverview: (scope: CompanyScopeParam, params: { search: string; status: SaleStatus | 'ALL'; page: number; limit: number }) => {
    const query = new URLSearchParams({ ...scope, status: params.status, offset: String(params.page * params.limit), limit: String(params.limit) });
    if (params.search) query.set('search', params.search);
    return request<SalesOverview>(`/sales/overview?${query}`);
  },
  sale: (companyId: string, id: string) => request<SaleDetail>(`/sales/${id}`, {}, { companyId }),
  createSale: (companyId: string, input: SaleInput, key: string, options: { keepalive?: boolean } = {}) =>
    request<SaleDetail>('/sales', { method: 'POST', headers: { 'Idempotency-Key': key }, body: json(input), keepalive: options.keepalive }, { companyId }),
  updateSale: (companyId: string, id: string, expectedVersion: number, input: SaleInput, options: { keepalive?: boolean } = {}) =>
    request<SaleDetail>(`/sales/${id}`, { method: 'PATCH', body: json({ ...input, expectedVersion }), keepalive: options.keepalive }, { companyId }),
  updateConfirmedSale: (companyId: string, id: string, expectedVersion: number, input: ConfirmedSaleInput) =>
    request<SaleDetail>(`/sales/${id}/confirmed`, { method: 'PATCH', body: json({ ...input, expectedVersion }) }, { companyId }),
  confirmSale: (companyId: string, id: string, expectedVersion: number, initialReceipts: { installmentId: string; amount: string; paymentMethod: PaymentMethod; receivedOn: string }[]) =>
    request<SaleDetail>(`/sales/${id}/confirm`, { method: 'POST', body: json({ expectedVersion, initialReceipts }) }, { companyId }),
  cancelSale: (companyId: string, id: string, expectedVersion: number, reason: string) =>
    request<SaleDetail>(`/sales/${id}/cancel`, { method: 'POST', body: json({ expectedVersion, reason }) }, { companyId }),
  discardSale: (companyId: string, id: string, expectedVersion: number) =>
    request<void>(`/sales/${id}/discard`, { method: 'POST', body: json({ expectedVersion }) }, { companyId }),
  receiveSaleInstallment: (companyId: string, saleId: string, installmentId: string, input: { amount: string; paymentMethod: PaymentMethod; receivedOn: string; reference?: string | null }, key: string) =>
    request<SaleDetail>(`/sales/${saleId}/installments/${installmentId}/receipts`, { method: 'POST', headers: { 'Idempotency-Key': key }, body: json(input) }, { companyId }),
  reverseSaleReceipt: (companyId: string, saleId: string, movementId: string, reason: string, key: string) =>
    request<SaleDetail>(`/sales/${saleId}/receipts/${movementId}/reverse`, { method: 'POST', headers: { 'Idempotency-Key': key }, body: json({ reason }) }, { companyId }),
  financeLedger: (companyId: string, filters: FinanceLedgerFilters, cursor: string | null, limit = 20) => {
    const query = new URLSearchParams({ limit: String(limit) });
    for (const [key, value] of Object.entries(filters)) if (value) query.set(key, value);
    if (cursor) query.set('cursor', cursor);
    return request<FinanceLedgerList>(`/finance/ledger?${query}`, {}, { companyId });
  },
  financeLedgerSummary: (companyId: string, filters: FinanceLedgerFilters) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(filters)) if (value) query.set(key, value);
    return request<FinanceLedgerSummary>(`/finance/ledger/summary?${query}`, {}, { companyId });
  },
  financeLedgerOverview: (scope: CompanyScopeParam, filters: FinanceLedgerFilters, cursor: string | null, limit = 20) => {
    const query = new URLSearchParams({ ...scope, limit: String(limit) });
    for (const [key, value] of Object.entries(filters)) if (value) query.set(key, value);
    if (cursor) query.set('cursor', cursor);
    return request<FinanceLedgerOverviewList>(`/finance/overview/ledger?${query}`);
  },
  financeLedgerOverviewSummary: (scope: CompanyScopeParam, filters: FinanceLedgerFilters) => {
    const query = new URLSearchParams(scope);
    for (const [key, value] of Object.entries(filters)) if (value) query.set(key, value);
    return request<FinanceLedgerOverviewSummary>(`/finance/overview/ledger/summary?${query}`);
  },
  createManualEntry: (companyId: string, input: ManualEntryInput, key: string) =>
    request<ManualEntryResult>('/finance/manual-entries', { method: 'POST', headers: { 'Idempotency-Key': key }, body: json(input) }, { companyId }),
  manualInstallment: (companyId: string, installmentId: string) =>
    request<ManualInstallment>(`/finance/manual-installments/${installmentId}`, {}, { companyId }),
  settleManualInstallment: (companyId: string, installmentId: string, effectiveOn: string, key: string) =>
    request<ManualMovementResult>(`/finance/manual-installments/${installmentId}/settlements`, { method: 'POST', headers: { 'Idempotency-Key': key }, body: json({ effectiveOn }) }, { companyId }),
  reverseManualSettlement: (companyId: string, installmentId: string, movementId: string, reason: string, key: string) =>
    request<ManualMovementResult>(`/finance/manual-installments/${installmentId}/reversals`, { method: 'POST', headers: { 'Idempotency-Key': key }, body: json({ movementId, reason }) }, { companyId }),
  financeReceivables: (companyId: string, filters: FinanceFilters, cursor: string | null, limit = 20) => {
    const query = new URLSearchParams({ limit: String(limit) });
    for (const [key, value] of Object.entries(filters)) if (value) query.set(key, value);
    if (cursor) query.set('cursor', cursor);
    return request<FinanceList>(`/finance/receivables?${query}`, {}, { companyId });
  },
  financeSummary: (companyId: string, filters: FinanceFilters) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(filters)) if (value) query.set(key, value);
    return request<FinanceSummary>(`/finance/receivables/summary?${query}`, {}, { companyId });
  },
  financeDetail: (companyId: string, saleId: string) => request<FinanceDetail>(`/finance/receivables/${saleId}`, {}, { companyId }),
  updateFinanceDates: (companyId: string, saleId: string, installmentId: string, input: { expectedVersion: number; soldOn: string; dueOn: string | null }) =>
    request<FinanceDetail>(`/finance/receivables/${saleId}/payments/${installmentId}/dates`, { method: 'PATCH', body: json(input) }, { companyId }),
  crmForms: (companyId: string, params: { search?: string; status: CrmFormStatus | 'ALL'; page: number; limit: number }) => {
    const query = new URLSearchParams({ status: params.status, offset: String(params.page * params.limit), limit: String(params.limit) });
    if (params.search) query.set('search', params.search);
    return request<{ items: CrmFormListItem[]; total: number; limit: number; offset: number }>(`/crm/forms?${query}`, {}, { companyId });
  },
  managedFormsOverview: (scope: CompanyScopeParam, params: { search?: string; status: CrmFormStatus | 'ALL'; page: number; limit: number }) =>
    request<{ items: CrmFormListItem[]; total: number; limit: number; offset: number } & Consolidated>(`/crm/overview/managed-forms?${overviewQuery(scope, params, ['page', 'limit'], params.page * params.limit, params.limit)}`),
  crmForm: (companyId: string, id: string) => request<CrmForm>(`/crm/forms/${encodeURIComponent(id)}`, {}, { companyId }),
  crmFormSlugSuggestion: (companyId: string, source: string, signal?: AbortSignal) =>
    request<FormSlugSuggestion>(`/crm/forms/slug-suggestion?source=${encodeURIComponent(source)}`, { signal }, { companyId }),
  crmFormPreviewContext: (companyId: string) => request<FormPreviewContext>('/crm/forms/preview-context', {}, { companyId }),
  createCrmForm: (companyId: string, input: CrmFormInput, key: string) =>
    request<CrmForm>('/crm/forms', { method: 'POST', headers: { 'Idempotency-Key': key }, body: json(input) }, { companyId }),
  updateCrmForm: (companyId: string, id: string, input: Partial<Omit<CrmFormInput, 'slug'>> & { expectedVersion: number; status?: CrmFormStatus }) =>
    request<CrmForm>(`/crm/forms/${id}`, { method: 'PATCH', body: json(input) }, { companyId }),
  deleteCrmForm: (companyId: string, id: string, expectedVersion: number) =>
    request<void>(`/crm/forms/${id}`, { method: 'DELETE', body: json({ expectedVersion }) }, { companyId }),
  crmFormOptions: (companyId: string) => request<{ items: FormFilterOption[] }>('/crm/forms/options', {}, { companyId }),
  crmOverviewFormOptions: (scope: CompanyScopeParam) => request<{ items: FormFilterOption[] }>(`/crm/overview/forms?${new URLSearchParams(scope)}`),
  crmOpportunities: (companyId: string, filters: CrmFilters = {}, page = 0, limit = 20) => {
    const query = new URLSearchParams({ offset: String(page * limit), limit: String(limit) });
    for (const [key, value] of Object.entries(filters)) if (value !== undefined && value !== '' && value !== false) query.set(key, String(value));
    return request<CrmOpportunityList>(`/crm/opportunities?${query}`, {}, { companyId });
  },
  crmOverviewOpportunities: (scope: CompanyScopeParam, filters: CrmFilters, page = 0, limit = 20) =>
    request<CrmOpportunityList & Consolidated>(`/crm/overview/opportunities?${overviewQuery(scope, filters, ['contactId', 'pipelineId', 'stageId', 'primaryServiceId'], page * limit, limit)}`),
  crmLead: (companyId: string, id: string) => request<CrmLeadDetail>(`/crm/leads/${id}`, {}, { companyId }),
  crmLeads: (companyId: string, search = '') => request<{ items: CrmLead[]; total: number }>(`/crm/leads?limit=30&offset=0${search.trim() ? `&search=${encodeURIComponent(search.trim())}` : ''}`, {}, { companyId }),
  crmOpportunity: (companyId: string, id: string) => request<CrmOpportunityDetail>(`/crm/opportunities/${id}`, {}, { companyId }),
  createCrmLead: (companyId: string, input: CrmLeadInput, key: string) =>
    request<CrmCreateResult>('/crm/leads', { method: 'POST', headers: { 'Idempotency-Key': key }, body: json(input) }, { companyId }),
  updateCrmLead: (companyId: string, id: string, input: Partial<Omit<CrmLeadInput['lead'], 'taxId' | 'taxIdKind'>> & { expectedVersion: number }) =>
    request<CrmLead>(`/crm/leads/${id}`, { method: 'PATCH', body: json(input) }, { companyId }),
  updateCrmOpportunity: (companyId: string, id: string, input: { expectedVersion: number; title?: string; primaryServiceId?: string | null }) =>
    request<CrmOpportunityRecord>(`/crm/opportunities/${id}`, { method: 'PATCH', body: json(input) }, { companyId }),
  updateCrmStatus: (companyId: string, id: string, input: { expectedVersion: number; status: CrmStatus; reasonText?: string | null }) =>
    request<CrmOpportunityRecord>(`/crm/opportunities/${id}/status`, { method: 'PATCH', body: json(input) }, { companyId }),
  crmHistory: (companyId: string, leadId: string, page = 0, limit = 50) =>
    request<{ items: CrmActivity[]; total: number; limit: number; offset: number }>(`/crm/leads/${leadId}/history?offset=${page * limit}&limit=${limit}`, {}, { companyId }),
  addCrmNote: (companyId: string, leadId: string, opportunityId: string, note: string, key: string) =>
    request<{ id: string }>(`/crm/leads/${leadId}/notes`, { method: 'POST', headers: { 'Idempotency-Key': key }, body: json({ opportunityId, note }) }, { companyId }),
  crmPipelines: (companyId: string) => request<{ items: CrmPipeline[] }>('/crm/pipelines', {}, { companyId }),
  proposals: (companyId: string, filters: ProposalFilters = {}, page = 0, limit = 20) => {
    const query = new URLSearchParams({ offset: String(page * limit), limit: String(limit) });
    for (const [key, value] of Object.entries(filters)) if (value) query.set(key, value);
    return request<ProposalList>(`/crm/proposals?${query}`, {}, { companyId });
  },
  crmOverviewProposals: (scope: CompanyScopeParam, filters: ProposalFilters, page = 0, limit = 20) =>
    request<ProposalList & Consolidated>(`/crm/overview/proposals?${overviewQuery(scope, filters, ['contactId', 'customerId', 'opportunityId', 'serviceId'], page * limit, limit)}`),
  proposal: (companyId: string, id: string) => request<ProposalDetail>(`/crm/proposals/${id}`, {}, { companyId }),
  proposalPrefill: (companyId: string, input: { opportunityId?: string; customerId?: string; contactId?: string }) => request<ProposalPrefill>(`/crm/proposals/prefill?${new URLSearchParams(input as Record<string, string>)}`, {}, { companyId }),
  createProposal: (companyId: string, input: ProposalInput, key: string) => request<ProposalResult>('/crm/proposals', { method: 'POST', headers: { 'Idempotency-Key': key }, body: json(input) }, { companyId }),
  updateProposal: (companyId: string, id: string, input: Pick<ProposalInput, 'items'> & { expectedVersion: number }) => request<ProposalResult>(`/crm/proposals/${id}`, { method: 'PATCH', body: json(input) }, { companyId }),
  proposalAction: (companyId: string, id: string, action: 'send' | 'accept' | 'decline' | 'duplicate' | 'convert', input: { expectedVersion: number; reason?: string | null }, key: string) => request<ProposalResult>(`/crm/proposals/${id}/${action}`, { method: 'POST', headers: { 'Idempotency-Key': key }, body: json(input) }, { companyId }),
  proposalHistory: (companyId: string, id: string) => request<{ items: ProposalEvent[]; total: number }>(`/crm/proposals/${id}/history?limit=50&offset=0`, {}, { companyId }),
  proposalPdf: (companyId: string, id: string) => requestBlob(`/crm/proposals/${id}/pdf`, companyId),
  deleteProposal: (companyId: string, id: string) => request<void>(`/crm/proposals/${id}`, { method: 'DELETE' }, { companyId }),
  proposalSettings: (companyId: string) => request<ProposalSettings>('/crm/proposal-settings', {}, { companyId }),
  companySettings: (companyId: string) => request<CompanySettings>('/company-settings', {}, { companyId }),
  updateCompanySettings: (companyId: string, input: { expectedVersion: number } & Partial<CompanySettingsValues>) =>
    request<CompanySettings>('/company-settings', { method: 'PATCH', body: json(input) }, { companyId }),
  updateProposalSettings: (companyId: string, input: { expectedVersion: number; proposalSentStageId?: string | null }) => request<ProposalSettings>('/crm/proposal-settings', { method: 'PATCH', body: json(input) }, { companyId }),
  meetings: (companyId: string, filters: MeetingFilters, offset = 0, limit = 100) => {
    const query = new URLSearchParams({ from: filters.from, to: filters.to, offset: String(offset), limit: String(limit) });
    for (const [key, value] of Object.entries(filters)) if (key !== 'from' && key !== 'to' && value) query.set(key, value);
    return request<MeetingList>(`/crm/meetings?${query}`, {}, { companyId });
  },
  crmOverviewMeetings: (scope: CompanyScopeParam, filters: MeetingFilters, offset = 0, limit = 100) =>
    request<MeetingList & Consolidated>(`/crm/overview/meetings?${overviewQuery(scope, filters, ['contactId', 'opportunityId'], offset, limit)}`),
  crmOverviewResponsibles: (scope: CompanyScopeParam) =>
    request<{ items: { id: string; name: string }[] } & Consolidated>(`/crm/overview/responsibles?${new URLSearchParams(scope)}`),
  agendaOverviewResponsibles: (scope: CompanyScopeParam) =>
    request<{ items: { id: string; name: string }[] } & Consolidated>(`/crm/overview/meetings/responsibles?${new URLSearchParams(scope)}`),
  meeting: (companyId: string, id: string) => request<MeetingDetail>(`/crm/meetings/${id}`, {}, { companyId }),
  meetingResponsibles: (companyId: string) => request<{ items: { id: string; name: string }[] }>('/crm/meetings/responsibles', {}, { companyId }),
  meetingConflicts: (companyId: string, input: { assignedUserId: string; startsAt: string; endsAt: string; excludeMeetingId?: string }) => request<{ hasConflict: boolean; items: MeetingConflict[] }>('/crm/meetings/conflicts', { method: 'POST', body: json(input) }, { companyId }),
  createMeeting: (companyId: string, input: MeetingCreateInput, key: string) => request<{ meetingId: string; opportunityQualified: boolean }>('/crm/meetings', { method: 'POST', headers: { 'Idempotency-Key': key }, body: json(input) }, { companyId }),
  updateMeeting: (companyId: string, id: string, input: { expectedVersion: number; allowConflict?: boolean; assignedUserId?: string; timezone?: string; meetingUrl?: string | null; participants?: MeetingParticipant[]; reminderMinutes?: number[] }) => request<Meeting>(`/crm/meetings/${id}`, { method: 'PATCH', body: json(input) }, { companyId }),
  rescheduleMeeting: (companyId: string, id: string, input: { expectedVersion: number; startsAt: string; endsAt: string; timezone: string; allowConflict: boolean }) => request<Meeting>(`/crm/meetings/${id}/reschedule`, { method: 'POST', body: json(input) }, { companyId }),
  changeMeetingStatus: (companyId: string, id: string, input: { expectedVersion: number; status: MeetingStatus; outcomeNotes?: string | null; nextSteps?: string | null; cancellationReason?: string | null }) => request<Meeting>(`/crm/meetings/${id}/status`, { method: 'PATCH', body: json(input) }, { companyId }),
  reopenMeeting: (companyId: string, id: string, expectedVersion: number, allowConflict: boolean) => request<Meeting>(`/crm/meetings/${id}/reopen`, { method: 'POST', body: json({ expectedVersion, allowConflict }) }, { companyId }),
  meetingHistory: (companyId: string, id: string, offset = 0) => request<{ items: { id: string; kind: string; actorType: string; occurredAt: string }[]; total: number }>(`/crm/meetings/${id}/history?limit=50&offset=${offset}`, {}, { companyId }),
  meetingSettings: (companyId: string) => request<MeetingSettings>('/crm/meeting-settings', {}, { companyId }),
  updateMeetingSettings: (companyId: string, input: { expectedVersion: number; defaultReminderMinutes?: number | null; conflictPolicy?: 'WARN' | 'ALLOW' }) => request<MeetingSettings>('/crm/meeting-settings', { method: 'PATCH', body: json(input) }, { companyId }),
  meetingNotifications: (companyId: string) => request<{ items: MeetingNotification[]; total: number }>('/crm/notifications?limit=100&offset=0', {}, { companyId }),
  readMeetingNotification: (companyId: string, id: string) => request<MeetingNotification>(`/crm/notifications/${id}/read`, { method: 'PATCH', body: '{}' }, { companyId }),
  whatsappLinkStatus: (companyId: string) => request<WhatsAppLinkStatus>('/integrations/whatsapp/link/status', {}, { companyId }),
  whatsappUndelivered: (companyId: string) => request<WhatsAppUndelivered>('/integrations/whatsapp/link/undelivered', {}, { companyId }),
  createWhatsAppChallenge: (companyId: string, input: { mode?: 'NEW_NUMBER' | 'EXISTING_NUMBER'; linkId?: string } = {}) => request<WhatsAppLinkChallenge>('/integrations/whatsapp/link/challenges', { method: 'POST', body: json(input) }, { companyId }),
  whatsappChallengeStatus: (companyId: string, challengeId: string) => request<WhatsAppChallengeStatus>(`/integrations/whatsapp/link/challenges/${challengeId}`, {}, { companyId }),
  confirmWhatsAppLink: (companyId: string, challengeId: string) => request<{ linked: true; phoneE164: string | null; verifiedAt: string }>(`/integrations/whatsapp/link/challenges/${challengeId}/confirm`, { method: 'POST', body: '{}' }, { companyId }),
  disconnectWhatsApp: (companyId: string) => request<void>('/integrations/whatsapp/link', { method: 'DELETE' }, { companyId }),
};
