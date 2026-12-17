import { ALL_PERMISSIONS, ROLE_LABELS, type PermissionKey } from '@gestaonf/permissions';
import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  char,
  customType,
  date,
  foreignKey,
  bigint,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  smallint,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  varchar,
  text,
  type PgTableExtraConfigValue,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';

/** `bytea` com `Buffer` (o driver devolve e recebe Buffer). */
const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' });

const timestamps = {
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
};

// O catálogo do workspace gera os dois CHECKs de permissões (Spec 5.4).
const permissionCatalogSql = sql.raw(`ARRAY[${ALL_PERMISSIONS.map(key => `'${key}'`).join(',')}]::text[]`);
const roleLabelsSql = sql.raw(ROLE_LABELS.map(label => `'${label}'`).join(','));

const crmMaintenance = {
  ...timestamps,
  archivedAt: timestamp('archived_at', { withTimezone: true }),
  version: integer('version').default(1).notNull(),
};

export const emailMessages = pgTable('email_messages', {
  id: uuid('id').defaultRandom().primaryKey(),
  /** Nulo só nas mensagens de conta (Spec Endurecimento E4.1); a FK composta não se aplica com nulos (MATCH SIMPLE). */
  companyId: uuid('company_id').references(() => companies.id, { onDelete: 'restrict' }),
  createdByUserId: uuid('created_by_user_id'),
  requestKey: varchar('request_key', { length: 200 }).notNull(),
  requestHash: char('request_hash', { length: 64 }).notNull(),
  purpose: varchar('purpose', { length: 64 }).notNull(),
  fromAddress: varchar('from_address', { length: 320 }).notNull(),
  toAddress: varchar('to_address', { length: 254 }).notNull(),
  replyTo: varchar('reply_to', { length: 254 }),
  subject: varchar('subject', { length: 200 }).notNull(),
  textBody: text('text_body'),
  htmlBody: text('html_body'),
  encryptedPayload: text('encrypted_payload'),
  encryptionKeyId: varchar('encryption_key_id', { length: 40 }),
  invitationId: uuid('invitation_id').references(() => userInvitations.id, { onDelete: 'restrict' }),
  invitationVersion: integer('invitation_version'),
  /** AAD do payload cifrado das mensagens de conta (`password-reset:<id>`, `signup:<id>:<versão>`). Sem FK: a limpeza dos tokens não pode travar. */
  sensitiveRef: varchar('sensitive_ref', { length: 120 }),
  testMode: boolean('test_mode').notNull(),
  sendStatus: varchar('send_status', { length: 16 }).default('QUEUED').notNull(),
  deliveryStatus: varchar('delivery_status', { length: 16 }).default('PENDING').notNull(),
  providerEmailId: uuid('provider_email_id'),
  attempts: integer('attempts').default(0).notNull(),
  availableAt: timestamp('available_at', { withTimezone: true }).defaultNow().notNull(),
  firstAttemptAt: timestamp('first_attempt_at', { withTimezone: true }),
  lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }),
  leaseToken: uuid('lease_token'),
  leaseUntil: timestamp('lease_until', { withTimezone: true }),
  mayHaveSent: boolean('may_have_sent').default(false).notNull(),
  acceptedAt: timestamp('accepted_at', { withTimezone: true }),
  lastErrorCode: varchar('last_error_code', { length: 80 }),
  ...timestamps,
}, (t) => [
  foreignKey({ name: 'email_messages_company_user_fk', columns: [t.companyId, t.createdByUserId], foreignColumns: [companyUsers.companyId, companyUsers.userId] }).onDelete('restrict'),
  unique('email_messages_company_request_uq').on(t.companyId, t.requestKey),
  unique('email_messages_provider_uq').on(t.providerEmailId),
  index('email_messages_due_idx').on(t.sendStatus, t.availableAt),
  index('email_messages_company_created_idx').on(t.companyId, t.createdAt.desc(), t.id.desc()),
  index('email_messages_last_attempt_idx').on(t.lastAttemptAt.desc()),
  index('email_messages_recipient_idx').on(t.companyId, t.toAddress),
  check('email_messages_send_status_chk', sql`${t.sendStatus} IN ('QUEUED','SENDING','RETRYING','ACCEPTED','FAILED','UNKNOWN','CANCELED')`),
  check('email_messages_content_chk', sql`(${t.invitationId} IS NULL AND ${t.sensitiveRef} IS NULL AND ${t.textBody} IS NOT NULL AND ${t.htmlBody} IS NOT NULL AND ${t.encryptedPayload} IS NULL) OR ((${t.invitationId} IS NOT NULL OR ${t.sensitiveRef} IS NOT NULL) AND ${t.textBody} IS NULL AND ${t.htmlBody} IS NULL AND ((${t.encryptedPayload} IS NOT NULL AND ${t.encryptionKeyId} IS NOT NULL) OR ${t.sendStatus} IN ('ACCEPTED','FAILED','UNKNOWN','CANCELED')))`),
  check('email_messages_invitation_chk', sql`(${t.invitationId} IS NULL) = (${t.invitationVersion} IS NULL)`),
  check('email_messages_delivery_status_chk', sql`${t.deliveryStatus} IN ('PENDING','SENT','DELAYED','DELIVERED','FAILED','SUPPRESSED','BOUNCED','COMPLAINED')`),
  check('email_messages_attempts_chk', sql`${t.attempts} >= 0`),
  check('email_messages_accepted_chk', sql`${t.sendStatus} <> 'ACCEPTED' OR (${t.providerEmailId} IS NOT NULL AND ${t.acceptedAt} IS NOT NULL)`),
  check('email_messages_account_purpose_chk', sql`(${t.companyId} IS NULL) = (${t.purpose} IN ('SIGNUP_CODE','SIGNUP_EXISTING_ACCOUNT','PASSWORD_RESET','PASSWORD_CHANGED','BILLING_ALERT'))`),
  check('email_messages_account_author_chk', sql`(${t.companyId} IS NULL) = (${t.createdByUserId} IS NULL)`),
  check('email_messages_sensitive_source_chk', sql`${t.invitationId} IS NULL OR ${t.sensitiveRef} IS NULL`),
  uniqueIndex('email_messages_account_request_uq').on(t.requestKey).where(sql`${t.companyId} IS NULL`),
  index('email_messages_account_created_idx').on(t.createdAt).where(sql`${t.companyId} IS NULL`),
]);

/** Anexos congelados de um e-mail. Ficam fora de email_messages porque o despachante lê aquela linha a cada segundo. */
export const emailAttachments = pgTable('email_attachments', {
  id: uuid('id').defaultRandom().primaryKey(),
  emailMessageId: uuid('email_message_id').notNull().references(() => emailMessages.id, { onDelete: 'restrict' }),
  filename: varchar('filename', { length: 180 }).notNull(),
  contentType: varchar('content_type', { length: 80 }).notNull(),
  content: bytea('content').notNull(),
  sizeBytes: integer('size_bytes').notNull(),
  sha256: char('sha256', { length: 64 }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, t => [
  unique('email_attachments_message_filename_uq').on(t.emailMessageId, t.filename),
  check('email_attachments_size_chk', sql`${t.sizeBytes} BETWEEN 1 AND 10485760`),
  check('email_attachments_filename_chk', sql`length(btrim(${t.filename})) > 0`),
]);

export const accounts = pgTable('accounts', {
  id: uuid('id').defaultRandom().primaryKey(),
  ownerUserId: uuid('owner_user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
  name: varchar('name', { length: 200 }).notNull(),
  status: varchar('status', { length: 16 }).default('PENDING').notNull(),
  requestKey: varchar('request_key', { length: 200 }).notNull(),
  requestHash: char('request_hash', { length: 64 }).notNull(),
  ...timestamps,
}, t => [unique('accounts_owner_command_uq').on(t.ownerUserId, t.requestKey), index('accounts_owner_idx').on(t.ownerUserId), check('accounts_status_chk', sql`${t.status} IN ('PENDING','ACTIVE','SUSPENDED','CANCELED')`)]);

export const accountMembers = pgTable('account_members', {
  accountId: uuid('account_id').notNull().references(() => accounts.id, { onDelete: 'restrict' }),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
  roleLabel: varchar('role_label', { length: 20 }).notNull(),
  permissions: text('permissions').array().$type<PermissionKey[]>().default(sql`'{}'::text[]`).notNull(),
  version: integer('version').default(1).notNull(),
  ...timestamps,
}, t => [
  primaryKey({ name: 'account_members_pk', columns: [t.accountId, t.userId] }),
  check('account_members_role_label_chk', sql`${t.roleLabel} IN (${roleLabelsSql})`),
  check('account_members_permissions_chk', sql`${t.permissions} <@ ${permissionCatalogSql}`),
]);


export const publicRequestLimits = pgTable('public_request_limits', {
  key: char('key', { length: 64 }).primaryKey(),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
  count: integer('count').notNull(),
}, t => [index('public_request_limits_started_idx').on(t.startedAt)]);

export const accountSubscriptions = pgTable('account_subscriptions', {
  accountId: uuid('account_id').primaryKey().references(() => accounts.id, { onDelete: 'restrict' }),
  planCode: varchar('plan_code', { length: 40 }).default('BASE').notNull(),
  status: varchar('status', { length: 16 }).default('PENDING').notNull(),
  additionalUsersPerCompany: integer('additional_users_per_company').default(5).notNull(),
  currentPeriodEndsAt: timestamp('current_period_ends_at', { withTimezone: true }),
  source: varchar('source', { length: 16 }).default('PENDING').notNull(),
  version: integer('version').default(1).notNull(),
  ...timestamps,
}, t => [check('account_subscriptions_status_chk', sql`${t.status} IN ('PENDING','ACTIVE','SUSPENDED','CANCELED')`), check('account_subscriptions_limit_chk', sql`${t.additionalUsersPerCompany} >= 0`), check('account_subscriptions_source_chk', sql`${t.source} IN ('PENDING','LEGACY_DEV','BILLING','MANUAL','PLANS')`), check('account_subscriptions_period_chk', sql`${t.status} <> 'ACTIVE' OR ${t.source} IN ('LEGACY_DEV','PLANS') OR ${t.currentPeriodEndsAt} IS NOT NULL`)]);

export const userInvitations = pgTable('user_invitations', {
  id: uuid('id').defaultRandom().primaryKey(),
  accountId: uuid('account_id').notNull().references(() => accounts.id, { onDelete: 'restrict' }),
  invitedName: varchar('invited_name', { length: 200 }).notNull(),
  emailNormalized: varchar('email_normalized', { length: 254 }).notNull(),
  createdByUserId: uuid('created_by_user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
  tokenHash: char('token_hash', { length: 64 }).notNull().unique(),
  status: varchar('status', { length: 16 }).default('PENDING').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  acceptedByUserId: uuid('accepted_by_user_id').references(() => users.id, { onDelete: 'restrict' }),
  acceptedAt: timestamp('accepted_at', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  version: integer('version').default(1).notNull(),
  resendCount: integer('resend_count').default(0).notNull(),
  resendDay: date('resend_day'),
  lastSentAt: timestamp('last_sent_at', { withTimezone: true }),
  roleLabel: varchar('role_label', { length: 20 }).default('COLLABORATOR').notNull(),
  permissions: text('permissions').array().$type<PermissionKey[]>().default(sql`'{}'::text[]`).notNull(),
  ...timestamps,
}, t => [
  unique('user_invitations_account_id_uq').on(t.accountId, t.id),
  uniqueIndex('user_invitations_pending_email_uq').on(t.accountId, t.emailNormalized).where(sql`${t.status}='PENDING'`),
  index('user_invitations_account_idx').on(t.accountId, t.status, t.createdAt),
  index('user_invitations_expiry_idx').on(t.status, t.expiresAt),
  check('user_invitations_status_chk', sql`${t.status} IN ('PENDING','ACCEPTED','REVOKED','EXPIRED')`),
  check('user_invitations_email_chk', sql`${t.emailNormalized}=lower(btrim(${t.emailNormalized}))`),
  check('user_invitations_accepted_chk', sql`${t.status}<>'ACCEPTED' OR (${t.acceptedByUserId} IS NOT NULL AND ${t.acceptedAt} IS NOT NULL)`),
  check('user_invitations_revoked_chk', sql`${t.status}<>'REVOKED' OR ${t.revokedAt} IS NOT NULL`),
  check('user_invitations_role_label_chk', sql`${t.roleLabel} IN (${roleLabelsSql})`),
  check('user_invitations_permissions_chk', sql`${t.permissions} <@ ${permissionCatalogSql}`),
]);

export const userInvitationCompanies = pgTable('user_invitation_companies', {
  invitationId: uuid('invitation_id').notNull(), accountId: uuid('account_id').notNull(), companyId: uuid('company_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, t => [primaryKey({ columns: [t.invitationId, t.companyId] }), foreignKey({ columns: [t.accountId, t.invitationId], foreignColumns: [userInvitations.accountId, userInvitations.id] }).onDelete('restrict'), foreignKey({ columns: [t.accountId, t.companyId], foreignColumns: [companies.accountId, companies.id] }).onDelete('restrict'), index('user_invitation_companies_company_idx').on(t.companyId, t.invitationId)]);

export const userManagementCommands = pgTable('user_management_commands', {
  id: uuid('id').defaultRandom().primaryKey(), accountId: uuid('account_id').notNull().references(() => accounts.id), actorUserId: uuid('actor_user_id').notNull().references(() => users.id),
  requestKey: varchar('request_key', { length: 200 }).notNull(), requestHash: char('request_hash', { length: 64 }).notNull(), operation: varchar('operation', { length: 40 }).notNull(),
  invitationId: uuid('invitation_id'), resultUserId: uuid('result_user_id').references(() => users.id), result: jsonb('result').$type<Record<string, unknown>>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, t => [unique('user_management_commands_key_uq').on(t.accountId, t.actorUserId, t.requestKey), foreignKey({ columns: [t.accountId, t.invitationId], foreignColumns: [userInvitations.accountId, userInvitations.id] }).onDelete('restrict')]);

export const userManagementEvents = pgTable('user_management_events', {
  id: uuid('id').defaultRandom().primaryKey(), accountId: uuid('account_id').notNull().references(() => accounts.id), actorUserId: uuid('actor_user_id').references(() => users.id), targetUserId: uuid('target_user_id').references(() => users.id), invitationId: uuid('invitation_id'), companyId: uuid('company_id'),
  eventType: varchar('event_type', { length: 40 }).notNull(), changes: jsonb('changes').$type<Record<string, unknown>>().default({}).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, t => [foreignKey({ columns: [t.accountId, t.invitationId], foreignColumns: [userInvitations.accountId, userInvitations.id] }).onDelete('restrict'), foreignKey({ columns: [t.accountId, t.companyId], foreignColumns: [companies.accountId, companies.id] }).onDelete('restrict'), index('user_management_events_account_idx').on(t.accountId, t.createdAt), index('user_management_events_invitation_idx').on(t.invitationId, t.createdAt)]);

// Only signed event metadata is retained, including events that arrive before the send response.
export const emailEvents = pgTable('email_events', {
  id: uuid('id').defaultRandom().primaryKey(),
  providerEventId: varchar('provider_event_id', { length: 200 }).notNull().unique(),
  providerEmailId: uuid('provider_email_id').notNull(),
  eventType: varchar('event_type', { length: 64 }).notNull(),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => [index('email_events_provider_idx').on(t.providerEmailId, t.occurredAt)]);

export const storedFiles = pgTable('stored_files', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'restrict' }),
  createdByUserId: uuid('created_by_user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
  saleId: uuid('sale_id'),
  requestKey: varchar('request_key', { length: 128 }).notNull(),
  requestHash: char('request_hash', { length: 64 }).notNull(),
  fileName: varchar('file_name', { length: 180 }).notNull(),
  mimeType: varchar('mime_type', { length: 40 }).notNull(),
  expectedBytes: integer('expected_bytes').notNull(),
  sizeBytes: integer('size_bytes'),
  sha256: char('sha256', { length: 64 }),
  width: integer('width'),
  height: integer('height'),
  pageCount: integer('page_count'),
  bucket: varchar('bucket', { length: 63 }).notNull(),
  stagingKey: varchar('staging_key', { length: 240 }).notNull(),
  objectKey: varchar('object_key', { length: 240 }).notNull(),
  status: varchar('status', { length: 16 }).default('PENDING').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  putLeaseToken: uuid('put_lease_token'),
  putLeaseUntil: timestamp('put_lease_until', { withTimezone: true }),
  unattachedExpiresAt: timestamp('unattached_expires_at', { withTimezone: true }),
  readyAt: timestamp('ready_at', { withTimezone: true }),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
  stagingCleanedAt: timestamp('staging_cleaned_at', { withTimezone: true }),
  objectDeletedAt: timestamp('object_deleted_at', { withTimezone: true }),
  ...timestamps,
}, table => [
  foreignKey({ columns: [table.companyId, table.saleId], foreignColumns: [sales.companyId, sales.id], name: 'stored_files_sale_company_fk' }).onDelete('restrict'),
  unique('stored_files_company_id_id_uq').on(table.companyId, table.id),
  uniqueIndex('stored_files_command_uq').on(table.companyId, table.createdByUserId, table.requestKey),
  uniqueIndex('stored_files_staging_key_uq').on(table.stagingKey),
  uniqueIndex('stored_files_object_key_uq').on(table.objectKey),
  index('stored_files_company_ready_idx').on(table.companyId, table.status, table.createdAt, table.id),
  index('stored_files_staging_cleanup_idx').on(table.expiresAt).where(sql`${table.stagingCleanedAt} IS NULL`),
  index('stored_files_delete_cleanup_idx').on(table.status).where(sql`${table.status} = 'DELETING'`),
  index('stored_files_sale_idx').on(table.companyId, table.saleId).where(sql`${table.saleId} IS NOT NULL`),
  index('stored_files_unattached_cleanup_idx').on(table.unattachedExpiresAt).where(sql`${table.status} = 'READY' AND ${table.saleId} IS NULL`),
  check('stored_files_mime_chk', sql`${table.mimeType} IN ('image/jpeg', 'image/png', 'application/pdf')`),
  check('stored_files_status_chk', sql`${table.status} IN ('PENDING', 'READY', 'REJECTED', 'EXPIRED', 'DELETING', 'DELETED')`),
  check('stored_files_bytes_chk', sql`${table.expectedBytes} > 0 AND ${table.expectedBytes} <= 26214400 AND (${table.sizeBytes} IS NULL OR (${table.sizeBytes} > 0 AND ${table.sizeBytes} <= 26214400))`),
  check('stored_files_ready_chk', sql`${table.status} <> 'READY' OR (${table.sizeBytes} IS NOT NULL AND ${table.sha256} IS NOT NULL AND ${table.readyAt} IS NOT NULL AND ${table.deletedAt} IS NULL AND ${table.objectDeletedAt} IS NULL)`),
  check('stored_files_filename_chk', sql`length(btrim(${table.fileName})) > 0`),
]);

export const companies = pgTable(
  'companies',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    accountId: uuid('account_id').notNull().references(() => accounts.id, { onDelete: 'restrict' }),
    kind: varchar('kind', { length: 2 }).default('PJ').notNull(),
    legalName: varchar('legal_name', { length: 200 }),
    // Nome fantasia: é também o nome exibido da empresa em todo o sistema.
    tradeName: varchar('trade_name', { length: 200 }).notNull(),
    taxId: varchar('tax_id', { length: 14 }),
    email: varchar('email', { length: 254 }),
    phone: varchar('phone', { length: 32 }),
    accountingEmail: varchar('accounting_email', { length: 254 }),
    street: varchar('street', { length: 200 }),
    number: varchar('number', { length: 30 }),
    complement: varchar('complement', { length: 100 }),
    district: varchar('district', { length: 120 }),
    postalCode: varchar('postal_code', { length: 8 }),
    cityName: varchar('city_name', { length: 150 }),
    cityIbgeCode: varchar('city_ibge_code', { length: 7 }),
    stateCode: varchar('state_code', { length: 2 }),
    countryCode: varchar('country_code', { length: 2 }).default('BR').notNull(),
    municipalRegistration: varchar('municipal_registration', { length: 30 }),
    // Legado: sem escrita pela API nem uso na NFS-e; mantido para a futura NF-e/NFC-e.
    stateRegistration: varchar('state_registration', { length: 30 }),
    cnaeCode: varchar('cnae_code', { length: 7 }),
    simplesNationalOption: varchar('simples_national_option', { length: 1 }),
    simplesTaxationRegime: varchar('simples_taxation_regime', { length: 1 }),
    simplesIbsCbsRegime: varchar('simples_ibs_cbs_regime', { length: 1 }),
    // Alíquota do Simples Nacional (tributos aproximados, pTotTribSN), só usada pela ME/EPP (Spec Alíquota D1).
    simplesTotalTaxPercent: numeric('simples_total_tax_percent', { precision: 4, scale: 2 }),
    // Anexo atual dos serviços do Fator R (III ou V): informativo, não vai na DPS. Só ME/EPP (Spec Anexo IV D10).
    fatorRAnnex: varchar('fator_r_annex', { length: 3 }),
    caepfCode: varchar('caepf_code', { length: 14 }),
    specialTaxRegime: varchar('special_tax_regime', { length: 1 }),
    // Tipo de emissão: escolhe o ambiente (e, com ele, a série) usado pela prévia e pela emissão das vendas.
    nfseEnvironment: varchar('nfse_environment', { length: 16 }).default('HOMOLOGATION').notNull(),
    timezone: varchar('timezone', { length: 64 }).default('America/Sao_Paulo').notNull(),
    locale: varchar('locale', { length: 16 }).default('pt-BR').notNull(),
    status: varchar('status', { length: 16 }).default('ACTIVE').notNull(),
    logoId: uuid('logo_id'),
    ...timestamps,
  },
  (table) => [
    unique('companies_account_id_id_uq').on(table.accountId, table.id),
    check('companies_trade_name_nonblank_chk', sql`length(btrim(${table.tradeName})) > 0`),
    check('companies_kind_chk', sql`${table.kind} IN ('PF', 'PJ')`),
    check('companies_tax_id_chk', sql`${table.taxId} IS NULL OR (${table.kind} = 'PF' AND ${table.taxId} ~ '^[0-9]{11}$') OR (${table.kind} = 'PJ' AND ${table.taxId} ~ '^[A-Z0-9]{12}[0-9]{2}$')`),
    check('companies_postal_code_chk', sql`${table.postalCode} IS NULL OR ${table.postalCode} ~ '^[0-9]{8}$'`),
    check('companies_city_ibge_code_chk', sql`${table.cityIbgeCode} IS NULL OR ${table.cityIbgeCode} ~ '^[0-9]{7}$'`),
    check('companies_state_code_chk', sql`${table.stateCode} IS NULL OR ${table.stateCode} ~ '^[A-Z]{2}$'`),
    check('companies_country_code_chk', sql`${table.countryCode} ~ '^[A-Z]{2}$'`),
    check('companies_cnae_code_chk', sql`${table.cnaeCode} IS NULL OR ${table.cnaeCode} ~ '^[0-9]{7}$'`),
    check('companies_simples_option_chk', sql`${table.simplesNationalOption} IS NULL OR ${table.simplesNationalOption} IN ('1','2','3','4')`),
    check('companies_simples_taxation_chk', sql`${table.simplesTaxationRegime} IS NULL OR ${table.simplesTaxationRegime} IN ('1','2','3')`),
    check('companies_special_tax_regime_chk', sql`${table.specialTaxRegime} IS NULL OR ${table.specialTaxRegime} IN ('0','1','2','3','4','5','6','9')`),
    check('companies_simples_ibs_cbs_chk', sql`${table.simplesIbsCbsRegime} IS NULL OR ${table.simplesIbsCbsRegime} IN ('1','2','3')`),
    // Limite = SIMPLES_TOTAL_TAX_MAX (backend/src/fiscal/simples-regime.ts); o SQL não importa o código.
    check('companies_simples_total_tax_chk', sql`${table.simplesTotalTaxPercent} IS NULL OR (${table.simplesTotalTaxPercent} > 0 AND ${table.simplesTotalTaxPercent} <= 33)`),
    check('companies_fator_r_annex_chk', sql`${table.fatorRAnnex} IS NULL OR ${table.fatorRAnnex} IN ('III', 'V')`),
    check('companies_nfse_environment_chk', sql`${table.nfseEnvironment} IN ('HOMOLOGATION','PRODUCTION')`),
    check('companies_caepf_chk', sql`${table.caepfCode} IS NULL OR (${table.kind} = 'PF' AND ${table.caepfCode} ~ '^[0-9]{14}$')`),
    check('companies_status_chk', sql`${table.status} IN ('ACTIVE', 'INACTIVE')`),
    foreignKey({ name: 'companies_logo_owner_fk', columns: [table.id, table.logoId], foreignColumns: [companyLogoFiles.companyId, companyLogoFiles.id] }).onDelete('restrict'),
  ],
);

export const companyFiscalCertificates = pgTable('company_fiscal_certificates', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'restrict' }),
  status: varchar('status', { length: 16 }).default('ACTIVE').notNull(),
  subjectTaxId: varchar('subject_tax_id', { length: 14 }).notNull(),
  fingerprintSha256: char('fingerprint_sha256', { length: 64 }).notNull(),
  serialNumber: varchar('serial_number', { length: 120 }).notNull(),
  subjectSummary: varchar('subject_summary', { length: 500 }).notNull(),
  issuerSummary: varchar('issuer_summary', { length: 500 }).notNull(),
  notBefore: timestamp('not_before', { withTimezone: true }).notNull(),
  notAfter: timestamp('not_after', { withTimezone: true }).notNull(),
  encryptedPayload: text('encrypted_payload'),
  encryptionKeyId: varchar('encryption_key_id', { length: 40 }).notNull(),
  createdByUserId: uuid('created_by_user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  disabledAt: timestamp('disabled_at', { withTimezone: true }),
}, (t) => [
  unique('company_fiscal_certificates_company_id_id_uq').on(t.companyId, t.id),
  uniqueIndex('company_fiscal_certificates_one_active_uq').on(t.companyId).where(sql`${t.status} = 'ACTIVE'`),
  check('company_fiscal_certificates_status_chk', sql`${t.status} IN ('ACTIVE','REPLACED','DISABLED')`),
  check('company_fiscal_certificates_payload_chk', sql`${t.status} <> 'ACTIVE' OR ${t.encryptedPayload} IS NOT NULL`),
]);

export const companyFiscalCertificateEvents = pgTable('company_fiscal_certificate_events', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'restrict' }),
  certificateId: uuid('certificate_id').notNull().references(() => companyFiscalCertificates.id, { onDelete: 'restrict' }),
  actorUserId: uuid('actor_user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
  action: varchar('action', { length: 24 }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => [index('company_fiscal_certificate_events_company_idx').on(t.companyId, t.createdAt)]);

export const users = pgTable(
  'users',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    name: varchar('name', { length: 200 }).notNull(),
    avatarId: uuid('avatar_id'),
    profileVersion: integer('profile_version').default(1).notNull(),
    email: varchar('email', { length: 254 }).notNull(),
    /** Spec Endurecimento E5.1: todo usuário tem e-mail verificado (cadastro por código, aceite de convite ou backfill da 0079). */
    emailVerifiedAt: timestamp('email_verified_at', { withTimezone: true }).notNull(),
    status: varchar('status', { length: 16 }).default('ACTIVE').notNull(),
    authVersion: integer('auth_version').default(1).notNull(),
    ...timestamps,
  },
  (table) => [
    check('users_name_nonblank_chk', sql`length(btrim(${table.name})) > 0`),
    check('users_name_trimmed_chk', sql`${table.name} = btrim(${table.name})`),
    check('users_profile_version_chk', sql`${table.profileVersion} > 0`),
    foreignKey({ name: 'users_avatar_owner_fk', columns: [table.id, table.avatarId], foreignColumns: [userAvatarFiles.userId, userAvatarFiles.id] }).onDelete('restrict'),
    check('users_email_normalized_chk', sql`${table.email} = lower(btrim(${table.email}))`),
    check('users_status_chk', sql`${table.status} IN ('ACTIVE', 'INACTIVE')`),
    check('users_auth_version_chk', sql`${table.authVersion} > 0`),
    uniqueIndex('users_email_lower_uq').on(sql`lower(${table.email})`),
  ],
);

export const userAvatarFiles = pgTable('user_avatar_files', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id').notNull().references((): AnyPgColumn => users.id, { onDelete: 'restrict' }),
  requestKey: varchar('request_key', { length: 200 }).notNull(),
  requestHash: char('request_hash', { length: 64 }).notNull(),
  inputMimeType: varchar('input_mime_type', { length: 32 }).notNull(),
  expectedBytes: integer('expected_bytes').notNull(),
  mimeType: varchar('mime_type', { length: 32 }),
  sizeBytes: integer('size_bytes'),
  width: integer('width'),
  height: integer('height'),
  sha256: char('sha256', { length: 64 }),
  bucket: text('bucket').notNull(),
  stagingKey: text('staging_key').notNull(),
  objectKey: text('object_key').notNull(),
  status: varchar('status', { length: 16 }).default('PENDING').notNull(),
  uploadExpiresAt: timestamp('upload_expires_at', { withTimezone: true }).notNull(),
  unattachedExpiresAt: timestamp('unattached_expires_at', { withTimezone: true }),
  readyAt: timestamp('ready_at', { withTimezone: true }),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
  stagingCleanedAt: timestamp('staging_cleaned_at', { withTimezone: true }),
  objectDeletedAt: timestamp('object_deleted_at', { withTimezone: true }),
  ...timestamps,
}, t => [
  unique('user_avatar_files_user_id_id_uq').on(t.userId, t.id),
  unique('user_avatar_files_request_uq').on(t.userId, t.requestKey),
  unique('user_avatar_files_staging_key_uq').on(t.stagingKey),
  unique('user_avatar_files_object_key_uq').on(t.objectKey),
  uniqueIndex('user_avatar_files_active_user_uq').on(t.userId).where(sql`${t.status} = 'ACTIVE'`),
  index('user_avatar_files_user_status_idx').on(t.userId, t.status),
  index('user_avatar_files_upload_expiry_idx').on(t.uploadExpiresAt),
  index('user_avatar_files_unattached_expiry_idx').on(t.unattachedExpiresAt),
  index('user_avatar_files_cleanup_idx').on(t.status, t.stagingCleanedAt, t.objectDeletedAt),
  check('user_avatar_files_status_chk', sql`${t.status} IN ('PENDING','READY','ACTIVE','REJECTED','EXPIRED','DELETING','DELETED')`),
  check('user_avatar_files_input_chk', sql`${t.inputMimeType} IN ('image/jpeg','image/png','image/webp') AND ${t.expectedBytes} BETWEEN 1 AND 5242880`),
  check('user_avatar_files_ready_chk', sql`${t.status} NOT IN ('READY','ACTIVE') OR (${t.mimeType} IS NOT NULL AND ${t.sizeBytes} IS NOT NULL AND ${t.width} IS NOT NULL AND ${t.height} IS NOT NULL AND ${t.mimeType} = 'image/webp' AND ${t.sizeBytes} BETWEEN 1 AND 1048576 AND ${t.width} BETWEEN 1 AND 512 AND ${t.height} BETWEEN 1 AND 512 AND ${t.sha256} IS NOT NULL AND ${t.readyAt} IS NOT NULL AND ${t.objectDeletedAt} IS NULL)`),
]);

export const companyLogoFiles = pgTable('company_logo_files', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull().references((): AnyPgColumn => companies.id, { onDelete: 'restrict' }),
  createdByUserId: uuid('created_by_user_id').notNull().references((): AnyPgColumn => users.id, { onDelete: 'restrict' }),
  requestKey: varchar('request_key', { length: 200 }).notNull(),
  requestHash: char('request_hash', { length: 64 }).notNull(),
  inputMimeType: varchar('input_mime_type', { length: 32 }).notNull(),
  expectedBytes: integer('expected_bytes').notNull(),
  mimeType: varchar('mime_type', { length: 32 }),
  sizeBytes: integer('size_bytes'),
  width: integer('width'),
  height: integer('height'),
  sha256: char('sha256', { length: 64 }),
  thumbSizeBytes: integer('thumb_size_bytes'),
  thumbWidth: integer('thumb_width'),
  thumbHeight: integer('thumb_height'),
  bucket: text('bucket').notNull(),
  stagingKey: text('staging_key').notNull(),
  objectKey: text('object_key').notNull(),
  thumbObjectKey: text('thumb_object_key').notNull(),
  status: varchar('status', { length: 16 }).default('PENDING').notNull(),
  uploadExpiresAt: timestamp('upload_expires_at', { withTimezone: true }).notNull(),
  unattachedExpiresAt: timestamp('unattached_expires_at', { withTimezone: true }),
  readyAt: timestamp('ready_at', { withTimezone: true }),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
  stagingCleanedAt: timestamp('staging_cleaned_at', { withTimezone: true }),
  objectDeletedAt: timestamp('object_deleted_at', { withTimezone: true }),
  /** Spec RLS 04, R6: lease de operação no arquivo (envio e limpeza), como put_lease_* de stored_files. */
  leaseToken: uuid('lease_token'),
  leaseUntil: timestamp('lease_until', { withTimezone: true }),
  ...timestamps,
}, t => [
  unique('company_logo_files_company_id_id_uq').on(t.companyId, t.id),
  unique('company_logo_files_request_uq').on(t.companyId, t.createdByUserId, t.requestKey),
  unique('company_logo_files_staging_key_uq').on(t.stagingKey),
  unique('company_logo_files_object_key_uq').on(t.objectKey),
  unique('company_logo_files_thumb_object_key_uq').on(t.thumbObjectKey),
  uniqueIndex('company_logo_files_active_company_uq').on(t.companyId).where(sql`${t.status} = 'ACTIVE'`),
  index('company_logo_files_company_status_idx').on(t.companyId, t.status),
  index('company_logo_files_upload_expiry_idx').on(t.uploadExpiresAt),
  index('company_logo_files_unattached_expiry_idx').on(t.unattachedExpiresAt),
  index('company_logo_files_cleanup_idx').on(t.status, t.stagingCleanedAt, t.objectDeletedAt),
  check('company_logo_files_status_chk', sql`${t.status} IN ('PENDING','READY','ACTIVE','REJECTED','EXPIRED','DELETING','DELETED')`),
  check('company_logo_files_input_chk', sql`${t.inputMimeType} IN ('image/jpeg','image/png','image/webp') AND ${t.expectedBytes} BETWEEN 1 AND 5242880`),
  // Os IS NOT NULL são necessários: um CHECK com resultado NULL (coluna nula) passa, ao contrário de FALSE.
  check('company_logo_files_ready_chk', sql`${t.status} NOT IN ('READY','ACTIVE') OR (${t.mimeType} IS NOT NULL AND ${t.sizeBytes} IS NOT NULL AND ${t.width} IS NOT NULL AND ${t.height} IS NOT NULL AND ${t.thumbSizeBytes} IS NOT NULL AND ${t.thumbWidth} IS NOT NULL AND ${t.thumbHeight} IS NOT NULL AND ${t.mimeType} = 'image/webp' AND ${t.sizeBytes} BETWEEN 1 AND 2097152 AND ${t.width} BETWEEN 1 AND 1080 AND ${t.height} BETWEEN 1 AND 1080 AND ${t.sha256} IS NOT NULL AND ${t.thumbSizeBytes} BETWEEN 1 AND 131072 AND ${t.thumbWidth} = 128 AND ${t.thumbHeight} = 128 AND ${t.readyAt} IS NOT NULL AND ${t.objectDeletedAt} IS NULL)`),
]);

export const userCredentials = pgTable('user_credentials', {
  userId: uuid('user_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  passwordHash: text('password_hash').notNull(),
  passwordChangedAt: timestamp('password_changed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const authSessions = pgTable(
  'auth_sessions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: varchar('token_hash', { length: 64 }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    authVersion: integer('auth_version').default(1).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [uniqueIndex('auth_sessions_token_hash_uq').on(table.tokenHash), index('auth_sessions_user_id_idx').on(table.userId)],
);

/** Spec Endurecimento E4.2: token de redefinição de senha. Só o sha256 é guardado; no máximo um ativo por usuário. */
export const passwordResetTokens = pgTable('password_reset_tokens', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  tokenHash: char('token_hash', { length: 64 }).notNull().unique('password_reset_tokens_token_hash_uq'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  consumedAt: timestamp('consumed_at', { withTimezone: true }),
  supersededAt: timestamp('superseded_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  uniqueIndex('password_reset_tokens_active_user_uq').on(t.userId).where(sql`${t.consumedAt} IS NULL AND ${t.supersededAt} IS NULL`),
  index('password_reset_tokens_expires_idx').on(t.expiresAt),
]);

/**
 * Spec Endurecimento E5.1: cadastro à espera do código. A conta só nasce no `verify`.
 * Só o HMAC do código é guardado (`common/one-time-code.ts`); o hash da senha some ao consumir.
 */
export const signupRequests = pgTable('signup_requests', {
  id: uuid('id').defaultRandom().primaryKey(),
  emailNormalized: varchar('email_normalized', { length: 254 }).notNull(),
  name: varchar('name', { length: 200 }).notNull(),
  passwordHash: text('password_hash'),
  codeHash: char('code_hash', { length: 64 }).notNull(),
  /** Spec Endurecimento E5.3 (C-E5.1): sha256 do comprovante devolvido pelo cadastro; muda só no upsert do cadastro. */
  ticketHash: char('ticket_hash', { length: 64 }).notNull(),
  codeVersion: integer('code_version').default(1).notNull(),
  attempts: integer('attempts').default(0).notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  consumedAt: timestamp('consumed_at', { withTimezone: true }),
  ...timestamps,
}, (t) => [
  check('signup_requests_email_normalized_chk', sql`${t.emailNormalized} = lower(btrim(${t.emailNormalized}))`),
  check('signup_requests_name_nonblank_chk', sql`length(btrim(${t.name})) > 0`),
  check('signup_requests_name_trimmed_chk', sql`${t.name} = btrim(${t.name})`),
  check('signup_requests_code_version_chk', sql`${t.codeVersion} > 0`),
  check('signup_requests_attempts_chk', sql`${t.attempts} BETWEEN 0 AND 5`),
  check('signup_requests_password_chk', sql`(${t.consumedAt} IS NULL) = (${t.passwordHash} IS NOT NULL)`),
  uniqueIndex('signup_requests_active_email_uq').on(t.emailNormalized).where(sql`${t.consumedAt} IS NULL`),
  index('signup_requests_expires_idx').on(t.expiresAt),
]);

export const companyUsers = pgTable(
  'company_users',
  {
    companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'restrict' }),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
    role: varchar('role', { length: 20 }).notNull(),
    joinedViaInvitationId: uuid('joined_via_invitation_id'),
    version: integer('version').default(1).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
    status: varchar('status', { length: 16 }).default('ACTIVE').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ name: 'company_users_pk', columns: [table.companyId, table.userId] }),
    foreignKey({ name: 'company_users_invitation_company_fk', columns: [table.joinedViaInvitationId, table.companyId], foreignColumns: [userInvitationCompanies.invitationId, userInvitationCompanies.companyId] }).onDelete('restrict'),
    check('company_users_role_chk', sql`${table.role} IN ('OWNER', 'ADMIN', 'MANAGER', 'COLLABORATOR')`),
    check('company_users_status_chk', sql`${table.status} IN ('ACTIVE', 'INACTIVE')`),
    index('company_users_user_id_idx').on(table.userId),
  ],
);

export const customers = pgTable(
  'customers',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'restrict' }),
    kind: varchar('kind', { length: 2 }),
    name: varchar('name', { length: 200 }).notNull(),
    tradeName: varchar('trade_name', { length: 200 }),
    taxId: varchar('tax_id', { length: 14 }),
    email: varchar('email', { length: 254 }),
    phone: varchar('phone', { length: 32 }),
    notes: text('notes'),
    status: varchar('status', { length: 16 }).default('ACTIVE').notNull(),
    isSupplier: boolean('is_supplier').default(false).notNull(),
    street: varchar('street', { length: 200 }),
    number: varchar('number', { length: 30 }),
    complement: varchar('complement', { length: 100 }),
    district: varchar('district', { length: 120 }),
    postalCode: varchar('postal_code', { length: 8 }),
    cityName: varchar('city_name', { length: 150 }),
    cityIbgeCode: varchar('city_ibge_code', { length: 7 }),
    stateCode: varchar('state_code', { length: 2 }),
    countryCode: varchar('country_code', { length: 2 }).default('BR').notNull(),
    foreignTaxId: varchar('foreign_tax_id', { length: 40 }),
    noForeignTaxIdReason: varchar('no_foreign_tax_id_reason', { length: 1 }),
    foreignPostalCode: varchar('foreign_postal_code', { length: 11 }),
    foreignStateProvince: varchar('foreign_state_province', { length: 60 }),
    createdByUserId: uuid('created_by_user_id'),
    ...timestamps,
  },
  (table) => [
    unique('customers_company_id_id_uq').on(table.companyId, table.id),
    uniqueIndex('customers_company_tax_id_uq')
      .on(table.companyId, table.taxId)
      .where(sql`${table.taxId} IS NOT NULL`),
    index('customers_company_name_id_idx').on(table.companyId, table.name, table.id),
    index('customers_company_created_id_idx').on(table.companyId, table.createdAt.desc(), table.id.desc()),
    foreignKey({
      name: 'customers_created_by_company_user_fk',
      columns: [table.companyId, table.createdByUserId],
      foreignColumns: [companyUsers.companyId, companyUsers.userId],
    }).onDelete('restrict'),
    check('customers_kind_chk', sql`${table.kind} IN ('PF', 'PJ')`),
    check('customers_name_nonblank_chk', sql`length(btrim(${table.name})) > 0`),
    check('customers_trade_name_kind_chk', sql`${table.kind} IS NULL OR ${table.tradeName} IS NULL OR ${table.kind} = 'PJ'`),
    check('customers_status_chk', sql`${table.status} IN ('ACTIVE', 'INACTIVE')`),
    check(
      'customers_tax_id_shape_chk',
      sql`CASE WHEN ${table.taxId} IS NULL THEN ${table.kind} IS NULL ELSE ${table.kind} IS NOT NULL AND ((${table.kind} = 'PF' AND ${table.taxId} ~ '^[0-9]{11}$') OR (${table.kind} = 'PJ' AND ${table.taxId} ~ '^[A-Z0-9]{12}[0-9]{2}$')) END`,
    ),
    check('customers_postal_code_chk', sql`${table.postalCode} IS NULL OR ${table.postalCode} ~ '^[0-9]{8}$'`),
    check('customers_city_ibge_code_chk', sql`${table.cityIbgeCode} IS NULL OR ${table.cityIbgeCode} ~ '^[0-9]{7}$'`),
    check('customers_state_code_chk', sql`${table.stateCode} IS NULL OR ${table.stateCode} ~ '^[A-Z]{2}$'`),
    check('customers_country_code_chk', sql`${table.countryCode} ~ '^[A-Z]{2}$'`),
    check('customers_no_foreign_tax_id_reason_chk', sql`${table.noForeignTaxIdReason} IS NULL OR ${table.noForeignTaxIdReason} IN ('1','2')`),
    check('customers_foreign_identity_chk', sql`${table.foreignTaxId} IS NULL OR (${table.noForeignTaxIdReason} IS NULL AND length(btrim(${table.foreignTaxId})) > 0)`),
    check('customers_fiscal_text_chk', sql`(${table.foreignPostalCode} IS NULL OR length(btrim(${table.foreignPostalCode})) > 0) AND (${table.foreignStateProvince} IS NULL OR length(btrim(${table.foreignStateProvince})) > 0)`),
  ],
);

export const services = pgTable(
  'services',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'restrict' }),
    internalCode: varchar('internal_code', { length: 20 }),
    name: varchar('name', { length: 200 }).notNull(),
    description: text('description'),
    unitLabel: varchar('unit_label', { length: 16 }).default('UN').notNull(),
    suggestedUnitPrice: numeric('suggested_unit_price', { precision: 15, scale: 2 }),
    nationalTaxCode: varchar('national_tax_code', { length: 6 }),
    nbsCode: varchar('nbs_code', { length: 9 }),
    simplesActivityCode: varchar('simples_activity_code', { length: 2 }),
    // IBS/CBS (Spec IBS/CBS do Simples D1/D3): cIndOp + cClassTrib juntos, com a origem (AUTO = Anexo VIII, MANUAL = escolha do usuário). O CST é derivado.
    operationIndicatorCode: varchar('operation_indicator_code', { length: 6 }),
    ibsCbsClassCode: varchar('ibs_cbs_class_code', { length: 6 }),
    ibsCbsSource: varchar('ibs_cbs_source', { length: 8 }).$type<'AUTO' | 'MANUAL'>(),
    status: varchar('status', { length: 16 }).default('ACTIVE').notNull(),
    createdByUserId: uuid('created_by_user_id'),
    ...timestamps,
  },
  (table) => [
    unique('services_company_id_id_uq').on(table.companyId, table.id),
    uniqueIndex('services_company_internal_code_uq')
      .on(table.companyId, sql`lower(${table.internalCode})`)
      .where(sql`${table.internalCode} IS NOT NULL`),
    index('services_company_status_name_id_idx').on(table.companyId, table.status, table.name, table.id),
    index('services_company_created_id_idx').on(table.companyId, table.createdAt.desc(), table.id.desc()),
    foreignKey({
      name: 'services_created_by_company_user_fk',
      columns: [table.companyId, table.createdByUserId],
      foreignColumns: [companyUsers.companyId, companyUsers.userId],
    }).onDelete('restrict'),
    check('services_name_chk', sql`length(btrim(${table.name})) > 0`),
    check('services_unit_chk', sql`length(btrim(${table.unitLabel})) > 0`),
    check('services_internal_code_chk', sql`${table.internalCode} IS NULL OR length(btrim(${table.internalCode})) > 0`),
    check('services_description_chk', sql`${table.description} IS NULL OR char_length(${table.description}) <= 2000`),
    check('services_simples_activity_chk', sql`${table.simplesActivityCode} IS NULL OR ${table.simplesActivityCode} IN ('07','08','09','10','11','12','13','14','90')`),
    check('services_price_chk', sql`${table.suggestedUnitPrice} IS NULL OR ${table.suggestedUnitPrice} >= 0`),
    check('services_national_tax_code_chk', sql`${table.nationalTaxCode} IS NULL OR ${table.nationalTaxCode} ~ '^[0-9]{6}$'`),
    check('services_nbs_code_chk', sql`${table.nbsCode} IS NULL OR ${table.nbsCode} ~ '^[0-9]{9}$'`),
    check('services_status_chk', sql`${table.status} IN ('ACTIVE', 'INACTIVE')`),
    check('services_operation_indicator_code_chk', sql`${table.operationIndicatorCode} IS NULL OR ${table.operationIndicatorCode} ~ '^[0-9]{6}$'`),
    check('services_ibs_cbs_class_code_chk', sql`${table.ibsCbsClassCode} IS NULL OR ${table.ibsCbsClassCode} ~ '^[0-9]{6}$'`),
    check('services_ibs_cbs_source_chk', sql`${table.ibsCbsSource} IS NULL OR ${table.ibsCbsSource} IN ('AUTO', 'MANUAL')`),
    check('services_ibs_cbs_pair_chk', sql`(${table.operationIndicatorCode} IS NULL AND ${table.ibsCbsClassCode} IS NULL AND ${table.ibsCbsSource} IS NULL)
      OR (${table.operationIndicatorCode} IS NOT NULL AND ${table.ibsCbsClassCode} IS NOT NULL AND ${table.ibsCbsSource} IS NOT NULL)`),
  ],
);

export const serviceMunicipalTaxCodes = pgTable(
  'service_municipal_tax_codes',
  {
    companyId: uuid('company_id').notNull(),
    serviceId: uuid('service_id').notNull(),
    municipalityIbgeCode: varchar('municipality_ibge_code', { length: 7 }).notNull(),
    municipalTaxCode: varchar('municipal_tax_code', { length: 3 }).notNull(),
    ...timestamps,
  },
  (table) => [
    primaryKey({ name: 'service_municipal_tax_codes_pk', columns: [table.companyId, table.serviceId, table.municipalityIbgeCode] }),
    foreignKey({
      name: 'service_municipal_tax_codes_service_fk',
      columns: [table.companyId, table.serviceId],
      foreignColumns: [services.companyId, services.id],
    }).onDelete('restrict'),
    check('service_municipal_tax_codes_city_chk', sql`${table.municipalityIbgeCode} ~ '^[0-9]{7}$'`),
    check('service_municipal_tax_codes_code_chk', sql`${table.municipalTaxCode} ~ '^[0-9]{3}$'`),
  ],
);

/** Registro permanente dos números de pedido, inclusive após o descarte da venda. */
export const saleOrderCodes = pgTable(
  'sale_order_codes',
  {
    companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'restrict' }),
    orderCode: char('order_code', { length: 5 }).notNull(),
    saleId: uuid('sale_id').notNull(),
    sourceProposalId: uuid('source_proposal_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    discardedAt: timestamp('discarded_at', { withTimezone: true }),
    discardedByUserId: uuid('discarded_by_user_id'),
  },
  (table) => [
    primaryKey({ name: 'sale_order_codes_pk', columns: [table.companyId, table.orderCode] }),
    foreignKey({
      name: 'sale_order_codes_discarded_by_fk',
      columns: [table.companyId, table.discardedByUserId],
      foreignColumns: [companyUsers.companyId, companyUsers.userId],
    }).onDelete('restrict'),
    check('sale_order_codes_code_chk', sql`${table.orderCode} ~ '^[0-9]{5}$'`),
    check('sale_order_codes_discard_chk', sql`(${table.discardedAt} IS NULL) = (${table.discardedByUserId} IS NULL)`),
  ],
);

export const sales = pgTable(
  'sales',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'restrict' }),
    orderCode: char('order_code', { length: 5 }).notNull(),
    workOrderNumber: varchar('work_order_number', { length: 40 }),
    customerId: uuid('customer_id').notNull(),
    customerKindSnapshot: varchar('customer_kind_snapshot', { length: 2 }),
    customerNameSnapshot: varchar('customer_name_snapshot', { length: 200 }).notNull(),
    customerTaxIdSnapshot: varchar('customer_tax_id_snapshot', { length: 14 }),
    status: varchar('status', { length: 16 }).default('DRAFT').notNull(),
    soldOn: date('sold_on'),
    subtotalAmount: numeric('subtotal_amount', { precision: 15, scale: 2 }).default('0.00').notNull(),
    discountAmount: numeric('discount_amount', { precision: 15, scale: 2 }).default('0.00').notNull(),
    totalAmount: numeric('total_amount', { precision: 15, scale: 2 }).default('0.00').notNull(),
    notes: text('notes'),
    fiscalSeriesId: uuid('fiscal_series_id'),
    createdByUserId: uuid('created_by_user_id').notNull(),
    idempotencyKey: uuid('idempotency_key').notNull(),
    sourceProposalId: uuid('source_proposal_id'),
    requestHash: varchar('request_hash', { length: 64 }).notNull(),
    version: integer('version').default(1).notNull(),
    confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
    canceledAt: timestamp('canceled_at', { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    unique('sales_company_id_id_uq').on(table.companyId, table.id),
    unique('sales_company_order_code_uq').on(table.companyId, table.orderCode),
    foreignKey({
      name: 'sales_order_code_registry_fk',
      columns: [table.companyId, table.orderCode],
      foreignColumns: [saleOrderCodes.companyId, saleOrderCodes.orderCode],
    }).onDelete('restrict'),
    unique('sales_company_idempotency_key_uq').on(table.companyId, table.idempotencyKey),
    uniqueIndex('sales_source_proposal_uq').on(table.companyId, table.sourceProposalId)
      .where(sql`${table.sourceProposalId} IS NOT NULL AND ${table.status} <> 'CANCELED'`),
    foreignKey({ name: 'sales_source_proposal_fk', columns: [table.companyId, table.sourceProposalId], foreignColumns: [crmProposals.companyId, crmProposals.id] }).onDelete('restrict'),
    foreignKey({ name: 'sales_fiscal_series_fk', columns: [table.companyId, table.fiscalSeriesId], foreignColumns: [nfseSeries.companyId, nfseSeries.id] }).onDelete('restrict'),
    index('sales_company_status_date_id_idx').on(table.companyId, table.status, table.soldOn.desc(), table.id),
    index('sales_company_customer_date_id_idx').on(table.companyId, table.customerId, table.soldOn.desc(), table.id),
    index('sales_company_work_order_number_idx').on(table.companyId, table.workOrderNumber)
      .where(sql`${table.workOrderNumber} IS NOT NULL`),
    index('sales_company_finance_recent_idx').on(table.companyId, table.confirmedAt.desc(), table.id.desc())
      .where(sql`${table.status} = 'CONFIRMED'`),
    foreignKey({
      name: 'sales_customer_company_fk',
      columns: [table.companyId, table.customerId],
      foreignColumns: [customers.companyId, customers.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'sales_created_by_company_user_fk',
      columns: [table.companyId, table.createdByUserId],
      foreignColumns: [companyUsers.companyId, companyUsers.userId],
    }).onDelete('restrict'),
    check('sales_order_code_chk', sql`${table.orderCode} ~ '^[0-9]{5}$'`),
    check('sales_work_order_number_chk', sql`${table.workOrderNumber} IS NULL OR length(btrim(${table.workOrderNumber})) > 0`),
    check('sales_customer_kind_snapshot_chk', sql`${table.customerKindSnapshot} IN ('PF', 'PJ')`),
    check('sales_customer_name_snapshot_chk', sql`length(btrim(${table.customerNameSnapshot})) > 0`),
    check('sales_customer_tax_id_snapshot_chk', sql`${table.customerTaxIdSnapshot} IS NULL OR (${table.customerKindSnapshot} = 'PF' AND ${table.customerTaxIdSnapshot} ~ '^[0-9]{11}$') OR (${table.customerKindSnapshot} = 'PJ' AND ${table.customerTaxIdSnapshot} ~ '^[A-Z0-9]{12}[0-9]{2}$')`),
    check('sales_status_chk', sql`${table.status} IN ('DRAFT', 'CONFIRMED', 'CANCELED')`),
    check('sales_amounts_chk', sql`${table.subtotalAmount} >= 0 AND ${table.discountAmount} >= 0 AND ${table.discountAmount} <= ${table.subtotalAmount} AND ${table.totalAmount} = ${table.subtotalAmount} - ${table.discountAmount}`),
    check('sales_version_chk', sql`${table.version} > 0`),
    check('sales_confirmed_chk', sql`${table.status} <> 'CONFIRMED' OR (${table.soldOn} IS NOT NULL AND ${table.confirmedAt} IS NOT NULL AND ${table.totalAmount} > 0)`),
    check('sales_canceled_chk', sql`(${table.status} = 'CANCELED') = (${table.canceledAt} IS NOT NULL)`),
    check('sales_request_hash_chk', sql`${table.requestHash} ~ '^[a-f0-9]{64}$'`),
  ],
);

export const saleItems = pgTable(
  'sale_items',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id').notNull(),
    saleId: uuid('sale_id').notNull(),
    serviceId: uuid('service_id').notNull(),
    position: integer('position').notNull(),
    serviceNameSnapshot: varchar('service_name_snapshot', { length: 200 }).notNull(),
    descriptionSnapshot: text('description_snapshot'),
    unitLabelSnapshot: varchar('unit_label_snapshot', { length: 16 }).notNull(),
    nationalTaxCodeSnapshot: varchar('national_tax_code_snapshot', { length: 6 }),
    nbsCodeSnapshot: varchar('nbs_code_snapshot', { length: 9 }),
    // Cópia da classificação IBS/CBS do serviço, renovada a cada salvamento do item (Spec IBS/CBS D2).
    operationIndicatorCodeSnapshot: varchar('operation_indicator_code_snapshot', { length: 6 }),
    ibsCbsClassCodeSnapshot: varchar('ibs_cbs_class_code_snapshot', { length: 6 }),
    taxProfileRevisionId: uuid('tax_profile_revision_id'),
    taxSnapshot: jsonb('tax_snapshot').$type<{ profileId?: string; profileName: string; effectiveFrom: string; issRatePercent: string | null; inssRatePercent: string | null; issWithholdingSuggestion: boolean | null; simplesTotalTaxPercent?: string | null }>(),
    quantity: numeric('quantity', { precision: 15, scale: 4 }).notNull(),
    unitPrice: numeric('unit_price', { precision: 15, scale: 2 }).notNull(),
    grossAmount: numeric('gross_amount', { precision: 15, scale: 2 }).notNull(),
    discountAmount: numeric('discount_amount', { precision: 15, scale: 2 }).default('0.00').notNull(),
    totalAmount: numeric('total_amount', { precision: 15, scale: 2 }).notNull(),
    performedOn: date('performed_on'),
    // Retenção de INSS do item (Spec Anexo IV D4, D5, RN14): campos da venda, preservados a cada salvamento enquanto não forem enviados.
    inssRatePercentOverride: numeric('inss_rate_percent_override', { precision: 7, scale: 4 }),
    inssMaterialsAmount: numeric('inss_materials_amount', { precision: 15, scale: 2 }).default('0').notNull(),
    inssEquipmentAmount: numeric('inss_equipment_amount', { precision: 15, scale: 2 }).default('0').notNull(),
    inssHospitalCleaning: boolean('inss_hospital_cleaning').default(false).notNull(),
    // Valores de materiais e equipamentos discriminados no contrato (IN RFB 2110, art. 116): com true não há base mínima; com false vale o piso do art. 117.
    inssContractItemized: boolean('inss_contract_itemized').default(false).notNull(),
    // Reserva legada (Spec Anexo IV D9): só o preenchimento grava; o app só a copia junto do tax_snapshot congelado.
    legacySimplesTotalTaxPercent: numeric('legacy_simples_total_tax_percent', { precision: 4, scale: 2 }),
    ...timestamps,
  },
  (table) => [
    unique('sale_items_company_sale_position_uq').on(table.companyId, table.saleId, table.position),
    foreignKey({
      name: 'sale_items_sale_company_fk',
      columns: [table.companyId, table.saleId],
      foreignColumns: [sales.companyId, sales.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'sale_items_service_company_fk',
      columns: [table.companyId, table.serviceId],
      foreignColumns: [services.companyId, services.id],
    }).onDelete('restrict'),
    foreignKey({ name: 'sale_items_tax_revision_fk', columns: [table.companyId, table.taxProfileRevisionId], foreignColumns: [nfseTaxProfileRevisions.companyId, nfseTaxProfileRevisions.id] }).onDelete('restrict'),
    check('sale_items_position_chk', sql`${table.position} > 0`),
    check('sale_items_name_chk', sql`length(btrim(${table.serviceNameSnapshot})) > 0`),
    check('sale_items_unit_chk', sql`length(btrim(${table.unitLabelSnapshot})) > 0`),
    check('sale_items_description_chk', sql`${table.descriptionSnapshot} IS NULL OR char_length(${table.descriptionSnapshot}) <= 2000`),
    check('sale_items_national_tax_code_chk', sql`${table.nationalTaxCodeSnapshot} IS NULL OR ${table.nationalTaxCodeSnapshot} ~ '^[0-9]{6}$'`),
    check('sale_items_nbs_code_chk', sql`${table.nbsCodeSnapshot} IS NULL OR ${table.nbsCodeSnapshot} ~ '^[0-9]{9}$'`),
    check('sale_items_operation_indicator_code_snapshot_chk', sql`${table.operationIndicatorCodeSnapshot} IS NULL OR ${table.operationIndicatorCodeSnapshot} ~ '^[0-9]{6}$'`),
    check('sale_items_ibs_cbs_class_code_snapshot_chk', sql`${table.ibsCbsClassCodeSnapshot} IS NULL OR ${table.ibsCbsClassCodeSnapshot} ~ '^[0-9]{6}$'`),
    check('sale_items_ibs_cbs_pair_chk', sql`(${table.operationIndicatorCodeSnapshot} IS NULL) = (${table.ibsCbsClassCodeSnapshot} IS NULL)`),
    check('sale_items_legacy_simples_total_tax_chk', sql`${table.legacySimplesTotalTaxPercent} IS NULL OR (${table.legacySimplesTotalTaxPercent} > 0 AND ${table.legacySimplesTotalTaxPercent} <= 33)`),
    check('sale_items_inss_rate_chk', sql`${table.inssRatePercentOverride} IS NULL OR ${table.inssRatePercentOverride} BETWEEN 0 AND 11`),
    check('sale_items_inss_deductions_chk', sql`${table.inssMaterialsAmount} >= 0 AND ${table.inssEquipmentAmount} >= 0 AND ${table.inssMaterialsAmount} + ${table.inssEquipmentAmount} <= ${table.totalAmount}`),
    check('sale_items_amounts_chk', sql`${table.quantity} > 0 AND ${table.unitPrice} >= 0 AND ${table.grossAmount} = round(${table.quantity} * ${table.unitPrice}, 2) AND ${table.discountAmount} >= 0 AND ${table.discountAmount} <= ${table.grossAmount} AND ${table.totalAmount} = ${table.grossAmount} - ${table.discountAmount}`),
  ],
);

// Fiscal configuration belongs to the company. A commercial sale may point at a
// series, but its DPS number is reserved only by a future emission command.
export const nfseSeries = pgTable('nfse_series', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'restrict' }),
  provider: varchar('provider', { length: 16 }).default('NATIONAL').notNull(),
  environment: varchar('environment', { length: 16 }).notNull(),
  issuerTaxIdSnapshot: varchar('issuer_tax_id_snapshot', { length: 14 }).notNull(),
  municipalityIbgeCode: varchar('municipality_ibge_code', { length: 7 }).notNull(),
  seriesNumber: integer('series_number').notNull(),
  initialNumber: bigint('initial_number', { mode: 'bigint' }).notNull(),
  nextNumber: bigint('next_number', { mode: 'bigint' }).notNull(),
  status: varchar('status', { length: 16 }).default('ACTIVE').notNull(),
  isDefault: boolean('is_default').default(false).notNull(),
  version: integer('version').default(1).notNull(),
  createdByUserId: uuid('created_by_user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
  ...timestamps,
}, (t) => [
  unique('nfse_series_company_id_id_uq').on(t.companyId, t.id),
  unique('nfse_series_identity_uq').on(t.provider, t.environment, t.issuerTaxIdSnapshot, t.municipalityIbgeCode, t.seriesNumber),
  uniqueIndex('nfse_series_default_uq').on(t.companyId, t.environment, t.issuerTaxIdSnapshot, t.municipalityIbgeCode).where(sql`${t.isDefault} AND ${t.status} = 'ACTIVE'`),
  index('nfse_series_company_environment_idx').on(t.companyId, t.environment, t.status),
  check('nfse_series_environment_chk', sql`${t.environment} IN ('HOMOLOGATION','PRODUCTION')`),
  check('nfse_series_provider_chk', sql`${t.provider} = 'NATIONAL'`),
  check('nfse_series_status_chk', sql`${t.status} IN ('ACTIVE','INACTIVE')`),
  check('nfse_series_city_chk', sql`${t.municipalityIbgeCode} ~ '^[0-9]{7}$'`),
  check('nfse_series_tax_id_chk', sql`${t.issuerTaxIdSnapshot} ~ '^[0-9]{11}$' OR ${t.issuerTaxIdSnapshot} ~ '^[A-Z0-9]{12}[0-9]{2}$'`),
  check('nfse_series_number_chk', sql`${t.seriesNumber} BETWEEN 1 AND 49999`),
  check('nfse_series_next_chk', sql`${t.initialNumber} BETWEEN 1 AND 999999999999999 AND ${t.nextNumber} BETWEEN ${t.initialNumber} AND 1000000000000000`),
]);

export const nfseSeriesAdjustments = pgTable('nfse_series_adjustments', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull(),
  seriesId: uuid('series_id').notNull(),
  oldNextNumber: bigint('old_next_number', { mode: 'bigint' }).notNull(),
  newNextNumber: bigint('new_next_number', { mode: 'bigint' }).notNull(),
  reason: varchar('reason', { length: 500 }).notNull(),
  actorUserId: uuid('actor_user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  foreignKey({ name: 'nfse_series_adjustments_series_fk', columns: [t.companyId, t.seriesId], foreignColumns: [nfseSeries.companyId, nfseSeries.id] }).onDelete('restrict'),
  check('nfse_series_adjustments_forward_chk', sql`${t.newNextNumber} > ${t.oldNextNumber}`),
]);

export const nfseTaxProfiles = pgTable('nfse_tax_profiles', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'restrict' }),
  name: varchar('name', { length: 160 }).notNull(),
  scope: varchar('scope', { length: 24 }).notNull(),
  serviceId: uuid('service_id'),
  municipalityIbgeCode: varchar('municipality_ibge_code', { length: 7 }),
  status: varchar('status', { length: 16 }).default('ACTIVE').notNull(),
  isDefault: boolean('is_default').default(false).notNull(),
  version: integer('version').default(1).notNull(),
  createdByUserId: uuid('created_by_user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
  ...timestamps,
}, (t) => [
  unique('nfse_tax_profiles_company_id_id_uq').on(t.companyId, t.id),
  foreignKey({ name: 'nfse_tax_profiles_service_fk', columns: [t.companyId, t.serviceId], foreignColumns: [services.companyId, services.id] }).onDelete('restrict'),
  uniqueIndex('nfse_tax_profiles_default_company_uq').on(t.companyId).where(sql`${t.status} = 'ACTIVE' AND ${t.isDefault} AND ${t.scope} = 'COMPANY'`),
  uniqueIndex('nfse_tax_profiles_default_service_uq').on(t.companyId, t.serviceId).where(sql`${t.status} = 'ACTIVE' AND ${t.isDefault} AND ${t.scope} = 'SERVICE'`),
  uniqueIndex('nfse_tax_profiles_default_city_uq').on(t.companyId, t.serviceId, t.municipalityIbgeCode).where(sql`${t.status} = 'ACTIVE' AND ${t.isDefault} AND ${t.scope} = 'SERVICE_MUNICIPALITY'`),
  index('nfse_tax_profiles_company_scope_idx').on(t.companyId, t.scope, t.status),
  check('nfse_tax_profiles_scope_chk', sql`(${t.scope} = 'COMPANY' AND ${t.serviceId} IS NULL AND ${t.municipalityIbgeCode} IS NULL) OR (${t.scope} = 'SERVICE' AND ${t.serviceId} IS NOT NULL AND ${t.municipalityIbgeCode} IS NULL) OR (${t.scope} = 'SERVICE_MUNICIPALITY' AND ${t.serviceId} IS NOT NULL AND ${t.municipalityIbgeCode} ~ '^[0-9]{7}$')`),
  check('nfse_tax_profiles_status_chk', sql`${t.status} IN ('ACTIVE','INACTIVE')`),
  check('nfse_tax_profiles_name_chk', sql`length(btrim(${t.name})) > 0`),
]);

export const nfseTaxProfileRevisions = pgTable('nfse_tax_profile_revisions', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull(),
  profileId: uuid('profile_id').notNull(),
  revision: integer('revision').notNull(),
  effectiveFrom: date('effective_from').notNull(),
  issRatePercent: numeric('iss_rate_percent', { precision: 7, scale: 4 }),
  inssRatePercent: numeric('inss_rate_percent', { precision: 7, scale: 4 }),
  issWithholdingSuggestion: boolean('iss_withholding_suggestion'),
  // Alíquota do Simples (tributos aproximados) deste controle; vale no lugar da da empresa (Spec Anexo IV D9). Mesmo limite de companies_simples_total_tax_chk.
  simplesTotalTaxPercent: numeric('simples_total_tax_percent', { precision: 5, scale: 2 }),
  notes: text('notes'),
  createdByUserId: uuid('created_by_user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  unique('nfse_tax_revisions_company_id_id_uq').on(t.companyId, t.id),
  unique('nfse_tax_revisions_profile_revision_uq').on(t.profileId, t.revision),
  unique('nfse_tax_revisions_profile_date_uq').on(t.profileId, t.effectiveFrom),
  foreignKey({ name: 'nfse_tax_revisions_profile_fk', columns: [t.companyId, t.profileId], foreignColumns: [nfseTaxProfiles.companyId, nfseTaxProfiles.id] }).onDelete('restrict'),
  check('nfse_tax_revisions_revision_chk', sql`${t.revision} > 0`),
  check('nfse_tax_revisions_iss_chk', sql`${t.issRatePercent} IS NULL OR ${t.issRatePercent} BETWEEN 0 AND 5`),
  check('nfse_tax_revisions_inss_chk', sql`${t.inssRatePercent} IS NULL OR ${t.inssRatePercent} BETWEEN 0 AND 100`),
  check('nfse_tax_profile_revisions_simples_total_tax_chk', sql`${t.simplesTotalTaxPercent} IS NULL OR (${t.simplesTotalTaxPercent} > 0 AND ${t.simplesTotalTaxPercent} <= 33)`),
]);

export const nfseDps = pgTable('nfse_dps', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull(),
  seriesId: uuid('series_id').notNull(),
  environment: varchar('environment', { length: 16 }).notNull(),
  issuerTaxIdSnapshot: varchar('issuer_tax_id_snapshot', { length: 14 }).notNull(),
  municipalityIbgeCode: varchar('municipality_ibge_code', { length: 7 }).notNull(),
  seriesNumber: integer('series_number').notNull(),
  dpsNumber: bigint('dps_number', { mode: 'bigint' }).notNull(),
  sourceSaleId: uuid('source_sale_id'),
  emissionId: uuid('emission_id'),
  groupKey: varchar('group_key', { length: 64 }),
  identifier: varchar('identifier', { length: 45 }),
  snapshot: jsonb('snapshot').$type<Record<string, unknown>>(),
  signedXml: text('signed_xml'),
  signedXmlSha256: varchar('signed_xml_sha256', { length: 64 }),
  certificateId: uuid('certificate_id'),
  lastError: text('last_error'),
  leaseToken: uuid('lease_token'),
  leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
  sentAt: timestamp('sent_at', { withTimezone: true }),
  nextActionAt: timestamp('next_action_at', { withTimezone: true }),
  status: varchar('status', { length: 16 }).default('RESERVED').notNull(),
  requestKey: uuid('request_key').notNull(),
  requestHash: varchar('request_hash', { length: 64 }).notNull(),
  createdByUserId: uuid('created_by_user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
  reservedAt: timestamp('reserved_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  unique('nfse_dps_identity_uq').on(t.environment, t.issuerTaxIdSnapshot, t.municipalityIbgeCode, t.seriesNumber, t.dpsNumber),
  unique('nfse_dps_request_key_uq').on(t.companyId, t.requestKey),
  unique('nfse_dps_company_id_id_uq').on(t.companyId, t.id),
  unique('nfse_dps_emission_group_uq').on(t.emissionId, t.groupKey),
  unique('nfse_dps_environment_identifier_uq').on(t.environment, t.identifier),
  foreignKey({ name: 'nfse_dps_emission_fk', columns: [t.companyId, t.emissionId], foreignColumns: [nfseEmissionRequests.companyId, nfseEmissionRequests.id] }).onDelete('restrict'),
  foreignKey({ name: 'nfse_dps_certificate_fk', columns: [t.companyId, t.certificateId], foreignColumns: [companyFiscalCertificates.companyId, companyFiscalCertificates.id] }).onDelete('restrict'),
  foreignKey({ name: 'nfse_dps_series_fk', columns: [t.companyId, t.seriesId], foreignColumns: [nfseSeries.companyId, nfseSeries.id] }).onDelete('restrict'),
  foreignKey({ name: 'nfse_dps_sale_fk', columns: [t.companyId, t.sourceSaleId], foreignColumns: [sales.companyId, sales.id] }).onDelete('restrict'),
  check('nfse_dps_status_chk', sql`${t.status} IN ('RESERVED','READY','SENDING','UNKNOWN','REJECTED','AUTHORIZED')`),
  check('nfse_dps_request_hash_chk', sql`${t.requestHash} ~ '^[a-f0-9]{64}$'`),
  // Trava da empresa (D8) e varredura de alertas: só as DPS sem destino decidido.
  index('nfse_dps_company_pending_idx').on(t.companyId).where(sql`${t.status} IN ('RESERVED','READY','SENDING','UNKNOWN')`),
]);

export const nfsePreviews = pgTable('nfse_previews', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull(),
  saleId: uuid('sale_id').notNull(),
  saleVersion: integer('sale_version').notNull(),
  requestKey: uuid('request_key').notNull(),
  requestHash: varchar('request_hash', { length: 64 }).notNull(),
  snapshotHash: varchar('snapshot_hash', { length: 64 }).notNull(),
  snapshot: jsonb('snapshot').$type<Record<string, unknown>>().notNull(),
  createdByUserId: uuid('created_by_user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, t => [
  unique('nfse_previews_company_id_id_uq').on(t.companyId, t.id),
  unique('nfse_previews_request_key_uq').on(t.companyId, t.requestKey),
  index('nfse_previews_sale_idx').on(t.companyId, t.saleId, t.createdAt),
  foreignKey({ name: 'nfse_previews_sale_fk', columns: [t.companyId, t.saleId], foreignColumns: [sales.companyId, sales.id] }).onDelete('restrict'),
]);

export const nfseEmissionRequests = pgTable('nfse_emission_requests', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull(),
  saleId: uuid('sale_id').notNull(),
  previewId: uuid('preview_id').notNull(),
  environment: varchar('environment', { length: 16 }).notNull(),
  requestKey: uuid('request_key').notNull(),
  requestHash: varchar('request_hash', { length: 64 }).notNull(),
  createdByUserId: uuid('created_by_user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
  kind: varchar('kind', { length: 16 }).default('ISSUE').notNull(),
  previousEmissionId: uuid('previous_emission_id'),
  substitutesDocumentId: uuid('substitutes_document_id'),
  /** Aviso de recusa encerrado (visto, não aplicável ou superado) — D15. */
  noticeClosedAt: timestamp('notice_closed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t): PgTableExtraConfigValue[] => [
  unique('nfse_emissions_company_id_id_uq').on(t.companyId, t.id),
  index('nfse_emissions_open_notice_idx').on(t.createdByUserId).where(sql`${t.noticeClosedAt} IS NULL`),
  unique('nfse_emissions_request_key_uq').on(t.companyId, t.requestKey),
  index('nfse_emissions_sale_idx').on(t.companyId, t.saleId, t.environment, t.createdAt),
  foreignKey({ name: 'nfse_emissions_previous_fk', columns: [t.companyId, t.previousEmissionId], foreignColumns: [t.companyId, t.id] }).onDelete('restrict'),
  foreignKey({ name: 'nfse_emissions_substitutes_fk', columns: [t.companyId, t.substitutesDocumentId], foreignColumns: [nfseDocuments.companyId, nfseDocuments.id] }).onDelete('restrict'),
  check('nfse_emissions_kind_chk', sql`${t.kind} IN ('ISSUE','SUBSTITUTION')`),
  check('nfse_emissions_substitution_chk', sql`(${t.kind}='SUBSTITUTION') = (${t.substitutesDocumentId} IS NOT NULL)`),
  foreignKey({ name: 'nfse_emissions_sale_fk', columns: [t.companyId, t.saleId], foreignColumns: [sales.companyId, sales.id] }).onDelete('restrict'),
  foreignKey({ name: 'nfse_emissions_preview_fk', columns: [t.companyId, t.previewId], foreignColumns: [nfsePreviews.companyId, nfsePreviews.id] }).onDelete('restrict'),
  check('nfse_emissions_environment_chk', sql`${t.environment} IN ('HOMOLOGATION','PRODUCTION')`),
]);

export const nfseDocuments = pgTable('nfse_documents', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull(),
  dpsId: uuid('dps_id').notNull(),
  environment: varchar('environment', { length: 16 }).notNull(),
  accessKey: varchar('access_key', { length: 50 }).notNull(),
  number: varchar('number', { length: 30 }).notNull(),
  officialXml: text('official_xml').notNull(),
  xmlSha256: varchar('xml_sha256', { length: 64 }).notNull(),
  authorizedAt: timestamp('authorized_at', { withTimezone: true }).notNull(),
  archiveStatus: varchar('archive_status', { length: 16 }).default('PENDING').notNull(),
  archiveKey: text('archive_key'),
  status: varchar('status', { length: 16 }).default('AUTHORIZED').notNull(),
  cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
  substitutedAt: timestamp('substituted_at', { withTimezone: true }),
  substitutedByDocumentId: uuid('substituted_by_document_id'),
  substitutionReasonCode: varchar('substitution_reason_code', { length: 2 }),
  substitutionReasonText: text('substitution_reason_text'),
  substitutionOpenedByUserId: uuid('substitution_opened_by_user_id').references(() => users.id, { onDelete: 'restrict' }),
  substitutionOpenedAt: timestamp('substitution_opened_at', { withTimezone: true }),
  substitutionSaleVersion: integer('substitution_sale_version'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, t => [
  unique('nfse_documents_company_id_id_uq').on(t.companyId, t.id),
  foreignKey({ name: 'nfse_documents_substituted_by_fk', columns: [t.companyId, t.substitutedByDocumentId], foreignColumns: [t.companyId, t.id] }).onDelete('restrict'),
  check('nfse_documents_status_chk', sql`${t.status} IN ('AUTHORIZED','CANCELLED','SUBSTITUTED')`),
  check('nfse_documents_substitution_code_chk', sql`${t.substitutionReasonCode} IS NULL OR ${t.substitutionReasonCode} IN ('01','02','03','04','05','99')`),
  check('nfse_documents_substitution_text_chk', sql`${t.substitutionReasonText} IS NULL OR char_length(${t.substitutionReasonText}) BETWEEN 15 AND 255`),
  check('nfse_documents_substitution_open_chk', sql`(${t.substitutionReasonCode} IS NULL) = (${t.substitutionOpenedByUserId} IS NULL) AND (${t.substitutionReasonCode} IS NULL) = (${t.substitutionOpenedAt} IS NULL) AND (${t.substitutionReasonCode} IS NULL) = (${t.substitutionSaleVersion} IS NULL)`),
  check('nfse_documents_substitution_99_chk', sql`${t.substitutionReasonCode} IS DISTINCT FROM '99' OR ${t.substitutionReasonText} IS NOT NULL`),
  unique('nfse_documents_dps_uq').on(t.companyId, t.dpsId),
  unique('nfse_documents_key_uq').on(t.environment, t.accessKey),
  foreignKey({ name: 'nfse_documents_dps_fk', columns: [t.companyId, t.dpsId], foreignColumns: [nfseDps.companyId, nfseDps.id] }).onDelete('restrict'),
  check('nfse_documents_environment_chk', sql`${t.environment} IN ('HOMOLOGATION','PRODUCTION')`),
  check('nfse_documents_archive_status_chk', sql`${t.archiveStatus} IN ('PENDING','ARCHIVED')`),
  index('nfse_documents_company_env_authorized_idx').on(t.companyId, t.environment, t.authorizedAt),
]);

export const nfseDocumentEvents = pgTable('nfse_document_events', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'restrict' }),
  documentId: uuid('document_id').notNull(),
  environment: varchar('environment', { length: 16 }).notNull(),
  eventType: varchar('event_type', { length: 6 }).notNull(),
  reasonCode: varchar('reason_code', { length: 2 }).notNull(),
  reasonText: text('reason_text').notNull(),
  identifier: varchar('identifier', { length: 59 }).notNull(),
  status: varchar('status', { length: 16 }).default('PENDING').notNull(),
  signedXml: text('signed_xml'),
  signedXmlSha256: varchar('signed_xml_sha256', { length: 64 }),
  certificateId: uuid('certificate_id'),
  officialXml: text('official_xml'),
  officialXmlSha256: varchar('official_xml_sha256', { length: 64 }),
  sequenceNumber: integer('sequence_number'),
  processedAt: timestamp('processed_at', { withTimezone: true }),
  lastError: text('last_error'),
  leaseToken: uuid('lease_token'),
  leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
  sentAt: timestamp('sent_at', { withTimezone: true }),
  nextActionAt: timestamp('next_action_at', { withTimezone: true }),
  // Retrato da chave "Cancelar nota cancela venda" no pedido e resultado do efeito na venda (Spec Configurações D9/D11).
  cancelSale: boolean('cancel_sale').default(false).notNull(),
  saleEffect: varchar('sale_effect', { length: 32 }),
  saleEffectAt: timestamp('sale_effect_at', { withTimezone: true }),
  requestKey: uuid('request_key').notNull(),
  requestHash: varchar('request_hash', { length: 64 }).notNull(),
  createdByUserId: uuid('created_by_user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
  /** Aviso de recusa encerrado (visto, não aplicável ou superado) — D15. */
  noticeClosedAt: timestamp('notice_closed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, t => [
  unique('nfse_document_events_company_id_id_uq').on(t.companyId, t.id),
  index('nfse_document_events_open_notice_idx').on(t.createdByUserId).where(sql`${t.noticeClosedAt} IS NULL`),
  unique('nfse_document_events_request_key_uq').on(t.companyId, t.requestKey),
  uniqueIndex('nfse_document_events_active_uq').on(t.documentId, t.eventType).where(sql`${t.status}<>'REJECTED'`),
  uniqueIndex('nfse_document_events_identifier_uq').on(t.environment, t.identifier).where(sql`${t.status}<>'REJECTED'`),
  index('nfse_document_events_document_idx').on(t.companyId, t.documentId, t.createdAt),
  index('nfse_document_events_company_pending_idx').on(t.companyId).where(sql`${t.status} IN ('PENDING','READY','SENDING','UNKNOWN')`),
  foreignKey({ name: 'nfse_document_events_document_fk', columns: [t.companyId, t.documentId], foreignColumns: [nfseDocuments.companyId, nfseDocuments.id] }).onDelete('restrict'),
  foreignKey({ name: 'nfse_document_events_certificate_fk', columns: [t.companyId, t.certificateId], foreignColumns: [companyFiscalCertificates.companyId, companyFiscalCertificates.id] }).onDelete('restrict'),
  check('nfse_document_events_environment_chk', sql`${t.environment} IN ('HOMOLOGATION','PRODUCTION')`),
  check('nfse_document_events_type_chk', sql`${t.eventType} IN ('101101')`),
  check('nfse_document_events_status_chk', sql`${t.status} IN ('PENDING','READY','SENDING','UNKNOWN','REGISTERED','REJECTED')`),
  check('nfse_document_events_reason_chk', sql`${t.reasonCode} IN ('1','2','9') AND char_length(${t.reasonText}) BETWEEN 15 AND 255`),
  check('nfse_document_events_request_hash_chk', sql`${t.requestHash} ~ '^[a-f0-9]{64}$'`),
  check('nfse_document_events_sale_effect_chk', sql`${t.saleEffect} IS NULL OR ${t.saleEffect} IN ('SALE_CANCELED','SALE_ALREADY_CANCELED','KEPT_NOT_CONFIRMED','KEPT_IN_PROGRESS','KEPT_ACTIVE_NOTES')`),
  check('nfse_document_events_sale_effect_cancel_chk', sql`${t.saleEffect} IS NULL OR ${t.cancelSale}`),
  check('nfse_document_events_sale_effect_at_chk', sql`(${t.saleEffect} IS NULL) = (${t.saleEffectAt} IS NULL)`),
  index('nfse_document_events_sale_effect_pending_idx').on(t.companyId, t.processedAt).where(sql`${t.cancelSale} AND ${t.status} = 'REGISTERED' AND ${t.saleEffect} IS NULL`),
]);

export const nfseTransmissionAttempts = pgTable('nfse_transmission_attempts', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull(),
  dpsId: uuid('dps_id'),
  documentEventId: uuid('document_event_id'),
  operation: varchar('operation', { length: 16 }).notNull(),
  outcome: varchar('outcome', { length: 24 }).default('STARTED').notNull(),
  httpStatus: integer('http_status'),
  errorCode: varchar('error_code', { length: 80 }),
  message: text('message'),
  response: jsonb('response').$type<Record<string, unknown>>(),
  startedAt: timestamp('started_at', { withTimezone: true }).defaultNow().notNull(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
}, t => [
  foreignKey({ name: 'nfse_attempts_dps_fk', columns: [t.companyId, t.dpsId], foreignColumns: [nfseDps.companyId, nfseDps.id] }).onDelete('restrict'),
  foreignKey({ name: 'nfse_attempts_event_fk', columns: [t.companyId, t.documentEventId], foreignColumns: [nfseDocumentEvents.companyId, nfseDocumentEvents.id] }).onDelete('restrict'),
  index('nfse_attempts_event_idx').on(t.companyId, t.documentEventId, t.startedAt),
  check('nfse_attempts_target_chk', sql`(${t.dpsId} IS NOT NULL) <> (${t.documentEventId} IS NOT NULL)`),
  index('nfse_attempts_dps_idx').on(t.companyId, t.dpsId, t.startedAt),
  check('nfse_attempts_operation_chk', sql`${t.operation} IN ('SEND','LOOKUP_DPS','FETCH_NFSE','SEND_EVENT','LOOKUP_EVENT')`),
]);

export const nfseEvents = pgTable('nfse_events', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'restrict' }),
  emissionId: uuid('emission_id').notNull(),
  dpsId: uuid('dps_id'),
  actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'restrict' }),
  action: varchar('action', { length: 40 }).notNull(),
  message: text('message'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, t => [
  foreignKey({ name: 'nfse_events_emission_fk', columns: [t.companyId, t.emissionId], foreignColumns: [nfseEmissionRequests.companyId, nfseEmissionRequests.id] }).onDelete('restrict'),
  foreignKey({ name: 'nfse_events_dps_fk', columns: [t.companyId, t.dpsId], foreignColumns: [nfseDps.companyId, nfseDps.id] }).onDelete('restrict'),
  index('nfse_events_emission_idx').on(t.companyId, t.emissionId, t.createdAt),
]);

/** Envios de XML ao contador (manuais e automáticos). Status exibido derivado em accountant-xml-delivery.service.ts. */
export const accountantXmlDeliveries = pgTable('accountant_xml_deliveries', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'restrict' }),
  period: date('period', { mode: 'string' }).notNull(),
  trigger: varchar('trigger', { length: 16 }).notNull(),
  requestedByUserId: uuid('requested_by_user_id').references(() => users.id, { onDelete: 'restrict' }),
  requestKey: uuid('request_key'),
  requestHash: char('request_hash', { length: 64 }),
  recipient: varchar('recipient', { length: 254 }).notNull(),
  documentCount: integer('document_count').notNull(),
  zipSizeBytes: integer('zip_size_bytes'),
  status: varchar('status', { length: 16 }).notNull(),
  failureCode: varchar('failure_code', { length: 40 }),
  emailMessageId: uuid('email_message_id').references(() => emailMessages.id, { onDelete: 'restrict' }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, t => [
  uniqueIndex('accountant_xml_deliveries_auto_uq').on(t.companyId, t.period).where(sql`${t.trigger} = 'AUTOMATIC'`),
  unique('accountant_xml_deliveries_request_key_uq').on(t.companyId, t.requestKey),
  index('accountant_xml_deliveries_company_created_idx').on(t.companyId, t.createdAt.desc(), t.id.desc()),
  check('accountant_xml_deliveries_period_chk', sql`extract(day from ${t.period}) = 1`),
  check('accountant_xml_deliveries_trigger_chk', sql`${t.trigger} IN ('MANUAL','AUTOMATIC')`),
  check('accountant_xml_deliveries_manual_chk', sql`(${t.trigger} = 'MANUAL') = (${t.requestedByUserId} IS NOT NULL AND ${t.requestKey} IS NOT NULL AND ${t.requestHash} IS NOT NULL)`),
  check('accountant_xml_deliveries_status_chk', sql`${t.status} IN ('QUEUED','EMPTY','FAILED')`),
  check('accountant_xml_deliveries_queued_chk', sql`(${t.status} = 'QUEUED') = (${t.emailMessageId} IS NOT NULL)`),
  check('accountant_xml_deliveries_failed_chk', sql`(${t.status} = 'FAILED') = (${t.failureCode} IS NOT NULL)`),
  check('accountant_xml_deliveries_failure_code_chk', sql`${t.failureCode} IS NULL OR ${t.failureCode} IN ('TOO_LARGE','RECIPIENT_NOT_ALLOWED','RECIPIENT_SUPPRESSED','SENDER_UNAVAILABLE')`),
  check('accountant_xml_deliveries_count_chk', sql`${t.documentCount} >= 0 AND (${t.status} <> 'EMPTY' OR ${t.documentCount} = 0)`),
  check('accountant_xml_deliveries_manual_status_chk', sql`${t.trigger} = 'AUTOMATIC' OR ${t.status} = 'QUEUED'`),
]);

export const saleInstallments = pgTable(
  'sale_installments',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id').notNull(),
    saleId: uuid('sale_id').notNull(),
    number: integer('number').notNull(),
    paycode: char('paycode', { length: 4 }),
    paymentMethod: varchar('payment_method', { length: 24 }).notNull(),
    amount: numeric('amount', { precision: 15, scale: 2 }).notNull(),
    dueOn: date('due_on'),
    initialReceivedOn: date('initial_received_on'),
    ...timestamps,
  },
  (table) => [
    unique('sale_installments_company_sale_id_uq').on(table.companyId, table.saleId, table.id),
    unique('sale_installments_company_sale_number_uq').on(table.companyId, table.saleId, table.number),
    uniqueIndex('sale_installments_company_sale_paycode_uq').on(table.companyId, table.saleId, table.paycode)
      .where(sql`${table.paycode} IS NOT NULL`),
    index('sale_installments_company_paycode_idx').on(table.companyId, table.paycode, table.saleId)
      .where(sql`${table.paycode} IS NOT NULL`),
    index('sale_installments_company_due_on_idx').on(table.companyId, table.dueOn),
    foreignKey({
      name: 'sale_installments_sale_company_fk',
      columns: [table.companyId, table.saleId],
      foreignColumns: [sales.companyId, sales.id],
    }).onDelete('restrict'),
    check('sale_installments_number_chk', sql`${table.number} > 0`),
    check('sale_installments_paycode_chk', sql`${table.paycode} IS NULL OR ${table.paycode} ~ '^[0-9]{4}$'`),
    check('sale_installments_method_chk', sql`${table.paymentMethod} IN ('PIX', 'CASH', 'CREDIT_CARD', 'DEBIT_CARD', 'BOLETO', 'TRANSFER', 'OTHER')`),
    check('sale_installments_amount_chk', sql`${table.amount} > 0`),
    check('sale_installments_payment_date_chk', sql`(${table.dueOn} IS NOT NULL AND ${table.initialReceivedOn} IS NULL) OR (${table.dueOn} IS NULL AND ${table.initialReceivedOn} IS NOT NULL)`),
  ],
);

export const receivables = pgTable(
  'receivables',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id').notNull(),
    saleId: uuid('sale_id').notNull(),
    saleInstallmentId: uuid('sale_installment_id').notNull(),
    originalAmount: numeric('original_amount', { precision: 15, scale: 2 }).notNull(),
    dueOn: date('due_on'),
    ...timestamps,
  },
  (table) => [
    unique('receivables_company_id_uq').on(table.companyId, table.id),
    unique('receivables_company_installment_uq').on(table.companyId, table.saleInstallmentId),
    index('receivables_company_due_on_idx').on(table.companyId, table.dueOn),
    index('receivables_company_sale_idx').on(table.companyId, table.saleId, table.saleInstallmentId),
    foreignKey({
      name: 'receivables_installment_company_sale_fk',
      columns: [table.companyId, table.saleId, table.saleInstallmentId],
      foreignColumns: [saleInstallments.companyId, saleInstallments.saleId, saleInstallments.id],
    }).onDelete('restrict'),
    check('receivables_amount_chk', sql`${table.originalAmount} > 0`),
  ],
);

export const receivableMovements = pgTable(
  'receivable_movements',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id').notNull(),
    receivableId: uuid('receivable_id').notNull(),
    kind: varchar('kind', { length: 16 }).notNull(),
    amount: numeric('amount', { precision: 15, scale: 2 }).notNull(),
    effectiveOn: date('effective_on').notNull(),
    paymentMethod: varchar('payment_method', { length: 24 }),
    reference: varchar('reference', { length: 100 }),
    reversesMovementId: uuid('reverses_movement_id'),
    createdByUserId: uuid('created_by_user_id').notNull(),
    idempotencyKey: uuid('idempotency_key'),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('receivable_movements_company_receivable_id_uq').on(table.companyId, table.receivableId, table.id),
    uniqueIndex('receivable_movements_company_idempotency_key_uq').on(table.companyId, table.idempotencyKey)
      .where(sql`${table.idempotencyKey} IS NOT NULL`),
    uniqueIndex('receivable_movements_one_reversal_uq').on(table.companyId, table.reversesMovementId)
      .where(sql`${table.reversesMovementId} IS NOT NULL`),
    index('receivable_movements_company_receivable_recorded_idx').on(table.companyId, table.receivableId, table.recordedAt),
    index('receivable_movements_company_effective_id_idx').on(table.companyId, table.effectiveOn, table.id),
    index('receivable_movements_company_receipt_date_idx').on(table.companyId, table.effectiveOn, table.receivableId)
      .where(sql`${table.kind} = 'RECEIPT'`),
    foreignKey({
      name: 'receivable_movements_receivable_company_fk',
      columns: [table.companyId, table.receivableId],
      foreignColumns: [receivables.companyId, receivables.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'receivable_movements_reversal_same_receivable_fk',
      columns: [table.companyId, table.receivableId, table.reversesMovementId],
      foreignColumns: [table.companyId, table.receivableId, table.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'receivable_movements_created_by_company_user_fk',
      columns: [table.companyId, table.createdByUserId],
      foreignColumns: [companyUsers.companyId, companyUsers.userId],
    }).onDelete('restrict'),
    check('receivable_movements_amount_chk', sql`${table.amount} > 0`),
    check('receivable_movements_kind_chk', sql`(${table.kind} = 'RECEIPT' AND ${table.reversesMovementId} IS NULL AND ${table.paymentMethod} IS NOT NULL AND ${table.paymentMethod} IN ('PIX', 'CASH', 'CREDIT_CARD', 'DEBIT_CARD', 'BOLETO', 'TRANSFER', 'OTHER')) OR (${table.kind} = 'REVERSAL' AND ${table.reversesMovementId} IS NOT NULL AND ${table.paymentMethod} IS NULL)`),
    check('receivable_movements_not_self_reversal_chk', sql`${table.reversesMovementId} IS NULL OR ${table.reversesMovementId} <> ${table.id}`),
    check('receivable_movements_reference_chk', sql`${table.reference} IS NULL OR length(btrim(${table.reference})) > 0`),
  ],
);

export const financeManualEntries = pgTable('finance_manual_entries', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull(),
  customerId: uuid('customer_id').notNull(),
  customerNameSnapshot: varchar('customer_name_snapshot', { length: 200 }).notNull(),
  type: varchar('type', { length: 7, enum: ['REVENUE', 'EXPENSE'] }).notNull(),
  totalAmount: numeric('total_amount', { precision: 15, scale: 2 }).notNull(),
  installmentCount: integer('installment_count').notNull(),
  postedOn: date('posted_on').notNull(),
  notes: varchar('notes', { length: 2000 }),
  createdByUserId: uuid('created_by_user_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  unique('finance_manual_entries_company_id_id_uq').on(t.companyId, t.id),
  foreignKey({ name: 'finance_manual_entries_customer_fk', columns: [t.companyId, t.customerId], foreignColumns: [customers.companyId, customers.id] }).onDelete('restrict'),
  foreignKey({ name: 'finance_manual_entries_creator_fk', columns: [t.companyId, t.createdByUserId], foreignColumns: [companyUsers.companyId, companyUsers.userId] }).onDelete('restrict'),
  index('finance_manual_entries_company_created_idx').on(t.companyId, t.createdAt, t.id),
  check('finance_manual_entries_type_chk', sql`${t.type} IN ('REVENUE', 'EXPENSE')`),
  check('finance_manual_entries_total_amount_chk', sql`${t.totalAmount} > 0 AND ${t.totalAmount} <> 'NaN'::numeric`),
  check('finance_manual_entries_installment_count_chk', sql`${t.installmentCount} BETWEEN 1 AND 100`),
]);

export const financeManualInstallments = pgTable('finance_manual_installments', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull(),
  entryId: uuid('entry_id').notNull(),
  number: integer('number').notNull(),
  amount: numeric('amount', { precision: 15, scale: 2 }).notNull(),
  dueOn: date('due_on').notNull(),
}, (t) => [
  unique('finance_manual_installments_company_id_id_uq').on(t.companyId, t.id),
  unique('finance_manual_installments_entry_number_uq').on(t.companyId, t.entryId, t.number),
  foreignKey({ name: 'finance_manual_installments_entry_fk', columns: [t.companyId, t.entryId], foreignColumns: [financeManualEntries.companyId, financeManualEntries.id] }).onDelete('restrict'),
  index('finance_manual_installments_company_due_idx').on(t.companyId, t.dueOn, t.id),
  check('finance_manual_installments_number_chk', sql`${t.number} BETWEEN 1 AND 100`),
  check('finance_manual_installments_amount_chk', sql`${t.amount} > 0 AND ${t.amount} <> 'NaN'::numeric`),
]);

export const financeManualMovements = pgTable('finance_manual_movements', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull(),
  installmentId: uuid('installment_id').notNull(),
  kind: varchar('kind', { length: 10, enum: ['SETTLEMENT', 'REVERSAL'] }).notNull(),
  amount: numeric('amount', { precision: 15, scale: 2 }).notNull(),
  effectiveOn: date('effective_on').notNull(),
  createdByUserId: uuid('created_by_user_id').notNull(),
  recordedAt: timestamp('recorded_at', { withTimezone: true }).defaultNow().notNull(),
  reversesMovementId: uuid('reverses_movement_id'),
  reason: varchar('reason', { length: 100 }),
}, (t) => [
  unique('finance_manual_movements_installment_id_uq').on(t.companyId, t.installmentId, t.id),
  uniqueIndex('finance_manual_movements_reversal_uq').on(t.companyId, t.reversesMovementId).where(sql`${t.kind} = 'REVERSAL'`),
  foreignKey({ name: 'finance_manual_movements_installment_fk', columns: [t.companyId, t.installmentId], foreignColumns: [financeManualInstallments.companyId, financeManualInstallments.id] }).onDelete('restrict'),
  foreignKey({ name: 'finance_manual_movements_creator_fk', columns: [t.companyId, t.createdByUserId], foreignColumns: [companyUsers.companyId, companyUsers.userId] }).onDelete('restrict'),
  foreignKey({ name: 'finance_manual_movements_original_fk', columns: [t.companyId, t.installmentId, t.reversesMovementId], foreignColumns: [t.companyId, t.installmentId, t.id] }).onDelete('restrict'),
  index('finance_manual_movements_installment_recorded_idx').on(t.companyId, t.installmentId, t.recordedAt, t.id),
  check('finance_manual_movements_amount_chk', sql`${t.amount} > 0 AND ${t.amount} <> 'NaN'::numeric`),
  check('finance_manual_movements_kind_chk', sql`
    (${t.kind} = 'SETTLEMENT' AND ${t.reversesMovementId} IS NULL AND ${t.reason} IS NULL)
    OR (${t.kind} = 'REVERSAL' AND ${t.reversesMovementId} IS NOT NULL AND ${t.reversesMovementId} <> ${t.id}
      AND ${t.reason} IS NOT NULL AND length(btrim(${t.reason})) BETWEEN 3 AND 100)
  `),
]);

export const financeManualCommands = pgTable('finance_manual_commands', {
  companyId: uuid('company_id').notNull(),
  idempotencyKey: uuid('idempotency_key').notNull(),
  actorUserId: uuid('actor_user_id').notNull(),
  requestHash: char('request_hash', { length: 64 }).notNull(),
  result: jsonb('result').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  primaryKey({ name: 'finance_manual_commands_pk', columns: [t.companyId, t.idempotencyKey] }),
  foreignKey({ name: 'finance_manual_commands_actor_fk', columns: [t.companyId, t.actorUserId], foreignColumns: [companyUsers.companyId, companyUsers.userId] }).onDelete('restrict'),
]);

export const saleStatusHistory = pgTable(
  'sale_status_history',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id').notNull(),
    saleId: uuid('sale_id').notNull(),
    fromStatus: varchar('from_status', { length: 16 }),
    toStatus: varchar('to_status', { length: 16 }).notNull(),
    actorUserId: uuid('actor_user_id').notNull(),
    reason: text('reason'),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('sale_status_history_company_sale_occurred_idx').on(table.companyId, table.saleId, table.occurredAt),
    foreignKey({
      name: 'sale_status_history_sale_company_fk',
      columns: [table.companyId, table.saleId],
      foreignColumns: [sales.companyId, sales.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'sale_status_history_actor_company_fk',
      columns: [table.companyId, table.actorUserId],
      foreignColumns: [companyUsers.companyId, companyUsers.userId],
    }).onDelete('restrict'),
    check('sale_status_history_from_chk', sql`${table.fromStatus} IS NULL OR ${table.fromStatus} IN ('DRAFT', 'CONFIRMED', 'CANCELED')`),
    check('sale_status_history_to_chk', sql`${table.toStatus} IN ('DRAFT', 'CONFIRMED', 'CANCELED')`),
    check('sale_status_history_transition_chk', sql`${table.fromStatus} IS DISTINCT FROM ${table.toStatus} AND (${table.fromStatus} IS NOT NULL OR ${table.toStatus} = 'DRAFT')`),
    check('sale_status_history_reason_chk', sql`(${table.toStatus} <> 'CANCELED' OR (${table.reason} IS NOT NULL AND length(btrim(${table.reason})) > 0)) AND (${table.reason} IS NULL OR length(btrim(${table.reason})) > 0)`),
  ],
);

export const saleReferenceHistory = pgTable(
  'sale_reference_history',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id').notNull(),
    saleId: uuid('sale_id').notNull(),
    oldWorkOrderNumber: varchar('old_work_order_number', { length: 40 }),
    newWorkOrderNumber: varchar('new_work_order_number', { length: 40 }),
    actorUserId: uuid('actor_user_id').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('sale_reference_history_company_sale_occurred_idx').on(table.companyId, table.saleId, table.occurredAt),
    foreignKey({
      name: 'sale_reference_history_sale_company_fk',
      columns: [table.companyId, table.saleId],
      foreignColumns: [sales.companyId, sales.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'sale_reference_history_actor_company_fk',
      columns: [table.companyId, table.actorUserId],
      foreignColumns: [companyUsers.companyId, companyUsers.userId],
    }).onDelete('restrict'),
    check('sale_reference_history_changed_chk', sql`${table.oldWorkOrderNumber} IS DISTINCT FROM ${table.newWorkOrderNumber}`),
    check('sale_reference_history_old_chk', sql`${table.oldWorkOrderNumber} IS NULL OR length(btrim(${table.oldWorkOrderNumber})) > 0`),
    check('sale_reference_history_new_chk', sql`${table.newWorkOrderNumber} IS NULL OR length(btrim(${table.newWorkOrderNumber})) > 0`),
  ],
);

export const whatsappConnections = pgTable(
  'whatsapp_connections',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    ownership: varchar('ownership', { length: 16 }).default('PLATFORM').notNull(),
    companyId: uuid('company_id').references(() => companies.id, { onDelete: 'restrict' }),
    environment: varchar('environment', { length: 16 }).default('DEVELOPMENT').notNull(),
    // Provedor do transporte. Os campos `meta_*`/`phone_number_id` só valem para META; `waha_*` só para WAHA (CHECKs abaixo).
    provider: varchar('provider', { length: 8 }).default('META').notNull(),
    metaAppId: varchar('meta_app_id', { length: 80 }),
    businessPortfolioId: varchar('business_portfolio_id', { length: 80 }),
    messagingAccountId: varchar('messaging_account_id', { length: 80 }),
    phoneNumberId: varchar('phone_number_id', { length: 80 }),
    whatsappAccountId: varchar('whatsapp_account_id', { length: 80 }),
    wahaSession: varchar('waha_session', { length: 80 }),
    wahaAccountId: varchar('waha_account_id', { length: 120 }),
    displayPhoneNumber: varchar('display_phone_number', { length: 32 }).notNull(),
    graphApiVersion: varchar('graph_api_version', { length: 16 }).default('v26.0'),
    status: varchar('status', { length: 20 }).default('ACTIVE').notNull(),
    // Geração da ativação (versão, sem FK). Só a conexão de plataforma ativa em cada ambiente a possui.
    activationId: uuid('activation_id'),
    activatedAt: timestamp('activated_at', { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    unique('whatsapp_connections_environment_phone_uq').on(table.environment, table.phoneNumberId),
    unique('whatsapp_connections_environment_waha_uq').on(table.environment, table.wahaSession, table.wahaAccountId),
    uniqueIndex('whatsapp_connections_platform_activation_uq').on(table.environment)
      .where(sql`${table.ownership} = 'PLATFORM' AND ${table.activationId} IS NOT NULL`),
    index('whatsapp_connections_company_status_idx').on(table.companyId, table.status),
    check('whatsapp_connections_provider_chk', sql`${table.provider} IN ('META', 'WAHA')`),
    check('whatsapp_connections_meta_fields_chk', sql`${table.provider} <> 'META' OR (${table.metaAppId} IS NOT NULL AND ${table.messagingAccountId} IS NOT NULL AND ${table.phoneNumberId} IS NOT NULL AND ${table.graphApiVersion} IS NOT NULL AND ${table.wahaSession} IS NULL AND ${table.wahaAccountId} IS NULL)`),
    check('whatsapp_connections_waha_fields_chk', sql`${table.provider} <> 'WAHA' OR (${table.wahaSession} IS NOT NULL AND ${table.wahaAccountId} IS NOT NULL AND ${table.metaAppId} IS NULL AND ${table.businessPortfolioId} IS NULL AND ${table.messagingAccountId} IS NULL AND ${table.phoneNumberId} IS NULL AND ${table.whatsappAccountId} IS NULL AND ${table.graphApiVersion} IS NULL)`),
    check('whatsapp_connections_activation_chk', sql`${table.activationId} IS NULL OR (${table.activatedAt} IS NOT NULL AND ${table.status} = 'ACTIVE')`),
    check('whatsapp_connections_ownership_chk', sql`${table.ownership} IN ('PLATFORM', 'COMPANY')`),
    check('whatsapp_connections_environment_chk', sql`${table.environment} IN ('DEVELOPMENT', 'PRODUCTION')`),
    check('whatsapp_connections_status_chk', sql`${table.status} IN ('ACTIVE', 'INACTIVE', 'ERROR')`),
    check('whatsapp_connections_owner_chk', sql`(${table.ownership} = 'PLATFORM' AND ${table.companyId} IS NULL) OR (${table.ownership} = 'COMPANY' AND ${table.companyId} IS NOT NULL)`),
  ],
);

export const whatsappLinks = pgTable(
  'whatsapp_links',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    connectionId: uuid('connection_id').notNull().references(() => whatsappConnections.id, { onDelete: 'restrict' }),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
    senderId: varchar('sender_id', { length: 80 }).notNull(),
    senderIdKind: varchar('sender_id_kind', { length: 16 }).default('WA_ID').notNull(),
    phoneE164: varchar('phone_e164', { length: 20 }),
    status: varchar('status', { length: 16 }).default('ACTIVE').notNull(),
    verifiedAt: timestamp('verified_at', { withTimezone: true }).defaultNow().notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex('whatsapp_links_connection_sender_active_uq').on(table.connectionId, table.senderId)
      .where(sql`${table.status} = 'ACTIVE'`),
    unique('whatsapp_links_identity_owner_uq').on(table.id, table.connectionId, table.userId),
    index('whatsapp_links_user_status_idx').on(table.userId, table.status),
    check('whatsapp_links_sender_kind_chk', sql`${table.senderIdKind} IN ('WA_ID', 'PHONE')`),
    check('whatsapp_links_status_chk', sql`${table.status} IN ('ACTIVE', 'REVOKED')`),
    check('whatsapp_links_revoked_chk', sql`(${table.status} = 'REVOKED') = (${table.revokedAt} IS NOT NULL)`),
  ],
);

// Endereço de chat (`@lid`) comprovado para um vínculo. Nasce na confirmação do usuário (ou, para vínculo já confirmado,
// no mapeamento autenticado do WAHA) e nunca de um candidato. Uma linha revogada é histórico: não autoriza ninguém.
export const whatsappIdentityAliases = pgTable(
  'whatsapp_identity_aliases',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    connectionId: uuid('connection_id').notNull(),
    linkId: uuid('link_id').notNull(),
    userId: uuid('user_id').notNull(),
    aliasChatId: varchar('alias_chat_id', { length: 120 }).notNull(),
    source: varchar('source', { length: 16 }).notNull(),
    status: varchar('status', { length: 16 }).default('ACTIVE').notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    foreignKey({ name: 'whatsapp_identity_aliases_identity_fk', columns: [table.linkId, table.connectionId, table.userId], foreignColumns: [whatsappLinks.id, whatsappLinks.connectionId, whatsappLinks.userId] }).onDelete('restrict'),
    uniqueIndex('whatsapp_identity_aliases_active_uq').on(table.connectionId, table.aliasChatId).where(sql`${table.status} = 'ACTIVE'`),
    uniqueIndex('whatsapp_identity_aliases_link_active_uq').on(table.linkId).where(sql`${table.status} = 'ACTIVE'`),
    check('whatsapp_identity_aliases_status_chk', sql`${table.status} IN ('ACTIVE', 'REVOKED')`),
    check('whatsapp_identity_aliases_revoked_chk', sql`(${table.status} = 'REVOKED') = (${table.revokedAt} IS NOT NULL)`),
    check('whatsapp_identity_aliases_source_chk', sql`${table.source} IN ('CONFIRMATION', 'WAHA_MAPPING')`),
    check('whatsapp_identity_aliases_lid_chk', sql`${table.aliasChatId} ~ '^[0-9]{5,30}@lid$'`),
  ],
);

export const whatsappLinkChallenges = pgTable(
  'whatsapp_link_challenges',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    connectionId: uuid('connection_id').notNull().references(() => whatsappConnections.id, { onDelete: 'restrict' }),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
    companyId: uuid('company_id').notNull(),
    tokenHash: char('token_hash', { length: 64 }).notNull(),
    mode: varchar('mode', { length: 20 }).default('NEW_NUMBER').notNull(),
    expectedLinkId: uuid('expected_link_id').references(() => whatsappLinks.id, { onDelete: 'restrict' }),
    candidateSenderId: varchar('candidate_sender_id', { length: 80 }),
    candidatePhoneE164: varchar('candidate_phone_e164', { length: 20 }),
    // Chat declarado pelo evento autenticado que gerou o candidato (WAHA). A confirmação o promove a alias.
    candidateChatId: varchar('candidate_chat_id', { length: 120 }),
    // Geração da ativação em que o desafio nasceu. Nulo = histórico sem autoridade.
    activationId: uuid('activation_id'),
    attempts: integer('attempts').default(0).notNull(),
    status: varchar('status', { length: 16 }).default('PENDING').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex('whatsapp_link_challenges_token_uq').on(table.tokenHash),
    index('whatsapp_link_challenges_user_status_idx').on(table.userId, table.status, table.expiresAt),
    foreignKey({
      name: 'whatsapp_link_challenges_company_user_fk',
      columns: [table.companyId, table.userId],
      foreignColumns: [companyUsers.companyId, companyUsers.userId],
    }).onDelete('restrict'),
    check('whatsapp_link_challenges_attempts_chk', sql`${table.attempts} >= 0`),
    check('whatsapp_link_challenges_mode_chk', sql`(${table.mode} = 'NEW_NUMBER' AND ${table.expectedLinkId} IS NULL) OR (${table.mode} = 'EXISTING_NUMBER' AND ${table.expectedLinkId} IS NOT NULL)`),
    check('whatsapp_link_challenges_status_chk', sql`${table.status} IN ('PENDING', 'CANDIDATE', 'CONFIRMED', 'EXPIRED', 'CANCELED')`),
  ],
);

export const whatsappLinkCompanies = pgTable('whatsapp_link_companies', {
  id: uuid('id').defaultRandom().primaryKey(),
  linkId: uuid('link_id').notNull(),
  connectionId: uuid('connection_id').notNull(),
  userId: uuid('user_id').notNull(),
  companyId: uuid('company_id').notNull(),
  challengeId: uuid('challenge_id').notNull().references(() => whatsappLinkChallenges.id, { onDelete: 'restrict' }),
  status: varchar('status', { length: 16 }).default('ACTIVE').notNull(),
  verifiedAt: timestamp('verified_at', { withTimezone: true }).defaultNow().notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  ...timestamps,
}, (table) => [
  foreignKey({ name: 'whatsapp_link_companies_identity_fk', columns: [table.linkId, table.connectionId, table.userId], foreignColumns: [whatsappLinks.id, whatsappLinks.connectionId, whatsappLinks.userId] }).onDelete('restrict'),
  foreignKey({ name: 'whatsapp_link_companies_membership_fk', columns: [table.companyId, table.userId], foreignColumns: [companyUsers.companyId, companyUsers.userId] }).onDelete('restrict'),
  unique('whatsapp_link_companies_context_uq').on(table.id, table.linkId, table.companyId, table.userId),
  uniqueIndex('whatsapp_link_companies_user_company_active_uq').on(table.connectionId, table.userId, table.companyId).where(sql`${table.status} = 'ACTIVE'`),
  uniqueIndex('whatsapp_link_companies_link_company_active_uq').on(table.linkId, table.companyId).where(sql`${table.status} = 'ACTIVE'`),
  check('whatsapp_link_companies_status_chk', sql`${table.status} IN ('ACTIVE', 'REVOKED')`),
  check('whatsapp_link_companies_revoked_chk', sql`(${table.status} = 'REVOKED') = (${table.revokedAt} IS NOT NULL)`),
]);

export const whatsappSessions = pgTable(
  'whatsapp_sessions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    linkId: uuid('link_id').notNull().references(() => whatsappLinks.id, { onDelete: 'restrict' }),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
    activeCompanyId: uuid('active_company_id'),
    mode: varchar('mode', { length: 16 }).default('NORMAL').notNull(),
    contextVersion: integer('context_version').default(1).notNull(),
    lastInboundAt: timestamp('last_inbound_at', { withTimezone: true }),
    lastOutboundAt: timestamp('last_outbound_at', { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    unique('whatsapp_sessions_link_uq').on(table.linkId),
    foreignKey({
      name: 'whatsapp_sessions_active_company_user_fk',
      columns: [table.activeCompanyId, table.userId],
      foreignColumns: [companyUsers.companyId, companyUsers.userId],
    }).onDelete('restrict'),
    check('whatsapp_sessions_mode_chk', sql`${table.mode} IN ('NORMAL', 'AWAITING_CONFIRMATION', 'PAUSED')`),
    check('whatsapp_sessions_context_version_chk', sql`${table.contextVersion} > 0`),
  ],
);

export const neroConversations = pgTable(
  'nero_conversations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    linkId: uuid('link_id').notNull().references(() => whatsappLinks.id, { onDelete: 'restrict' }),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
    companyId: uuid('company_id').references(() => companies.id, { onDelete: 'restrict' }),
    companyLinkId: uuid('company_link_id').references(() => whatsappLinkCompanies.id, { onDelete: 'restrict' }),
    status: varchar('status', { length: 20 }).default('AWAITING_COMPANY').notNull(),
    activationId: uuid('activation_id'),
    // Lista de empresas apresentada ao usuário no WAHA (posição -> vínculo), gravada com a saída da pergunta.
    // A escolha por número resolve contra este snapshot, nunca contra a lista recalculada.
    companyOptions: jsonb('company_options').$type<{ position: number; companyLinkId: string }[]>(),
    // Vínculos (whatsapp_link_companies.id) elegíveis quando a conversa foi aberta ou ampliada. company_id e company_link_id são só o foco.
    companyScope: jsonb('company_scope').$type<string[]>(),
    lastActivityAt: timestamp('last_activity_at', { withTimezone: true }).defaultNow().notNull(),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    closedReason: varchar('closed_reason', { length: 20 }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex('nero_conversations_link_open_uq').on(table.linkId).where(sql`${table.status} <> 'CLOSED'`),
    index('nero_conversations_link_date_idx').on(table.linkId, table.createdAt),
    foreignKey({ name: 'nero_conversations_company_user_fk', columns: [table.companyId, table.userId], foreignColumns: [companyUsers.companyId, companyUsers.userId] }).onDelete('restrict'),
    foreignKey({ name: 'nero_conversations_company_context_fk', columns: [table.companyLinkId, table.linkId, table.companyId, table.userId], foreignColumns: [whatsappLinkCompanies.id, whatsappLinkCompanies.linkId, whatsappLinkCompanies.companyId, whatsappLinkCompanies.userId] }).onDelete('restrict'),
    check('nero_conversations_context_chk', sql`(${table.companyLinkId} IS NULL) = (${table.companyId} IS NULL)`),
    check('nero_conversations_status_chk', sql`${table.status} IN ('AWAITING_COMPANY', 'ACTIVE', 'CLOSED')`),
    check('nero_conversations_company_scope_chk', sql`${table.companyScope} IS NULL OR jsonb_typeof(${table.companyScope}) = 'array'`),
    check('nero_conversations_closed_chk', sql`(${table.status} = 'CLOSED') = (${table.closedAt} IS NOT NULL)`),
    check('nero_conversations_company_options_chk', sql`${table.companyOptions} IS NULL OR jsonb_typeof(${table.companyOptions}) = 'array'`),
    check('nero_conversations_reason_chk', sql`${table.closedReason} IS NULL OR ${table.closedReason} IN ('IDLE', 'NEW_TOPIC', 'COMPANY_SWITCH', 'LINK_REVOKED', 'TRANSPORT_SWITCH')`),
  ],
);

export const neroMessages = pgTable(
  'nero_messages',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    seq: bigint('seq', { mode: 'number' }).generatedAlwaysAsIdentity(),
    conversationId: uuid('conversation_id').notNull().references(() => neroConversations.id, { onDelete: 'cascade' }),
    role: varchar('role', { length: 12 }).notNull(),
    source: varchar('source', { length: 12 }).default('TEXT').notNull(),
    content: text('content').notNull(),
    inboxEventId: uuid('inbox_event_id').references(() => whatsappInboxEvents.id, { onDelete: 'set null' }),
    outboundMessageId: uuid('outbound_message_id').references(() => whatsappOutboundMessages.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('nero_messages_conversation_seq_idx').on(table.conversationId, table.seq),
    index('nero_messages_created_idx').on(table.createdAt),
    check('nero_messages_role_chk', sql`${table.role} IN ('USER', 'ASSISTANT', 'TOOL')`),
    check('nero_messages_source_chk', sql`${table.source} IN ('TEXT', 'AUDIO', 'BUTTON', 'SYSTEM', 'MEDIA')`),
    check('nero_messages_content_chk', sql`length(btrim(${table.content})) > 0`),
  ],
);

export const whatsappConsentEvents = pgTable(
  'whatsapp_consent_events',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    linkId: uuid('link_id').notNull().references(() => whatsappLinks.id, { onDelete: 'restrict' }),
    companyLinkId: uuid('company_link_id').references(() => whatsappLinkCompanies.id, { onDelete: 'restrict' }),
    event: varchar('event', { length: 16 }).notNull(),
    source: varchar('source', { length: 20 }).notNull(),
    actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'restrict' }),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('whatsapp_consent_events_link_date_idx').on(table.linkId, table.occurredAt),
    check('whatsapp_consent_events_event_chk', sql`${table.event} IN ('GRANTED', 'REVOKED')`),
    check('whatsapp_consent_events_source_chk', sql`${table.source} IN ('WEB', 'WHATSAPP', 'ADMIN')`),
  ],
);

export const whatsappInboxEvents = pgTable(
  'whatsapp_inbox_events',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    connectionId: uuid('connection_id').notNull().references(() => whatsappConnections.id, { onDelete: 'restrict' }),
    providerMessageId: varchar('provider_message_id', { length: 256 }).notNull(),
    // Nulo enquanto o remetente WAHA não foi resolvido (`sender_resolution`). Meta sempre chega resolvido.
    senderId: varchar('sender_id', { length: 80 }),
    senderResolution: varchar('sender_resolution', { length: 12 }).default('RESOLVED').notNull(),
    activationId: uuid('activation_id'),
    chatId: varchar('chat_id', { length: 120 }),
    providerOccurredAt: timestamp('provider_occurred_at', { withTimezone: true }),
    eventType: varchar('event_type', { length: 32 }).notNull(),
    messageType: varchar('message_type', { length: 24 }),
    messageText: text('message_text'),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).defaultNow().notNull(),
    processedAt: timestamp('processed_at', { withTimezone: true }),
    processingError: text('processing_error'),
    transcriptionStatus: varchar('transcription_status', { length: 16 }),
    mediaSeconds: integer('media_seconds'),
    transcribedAt: timestamp('transcribed_at', { withTimezone: true }),
    redactedAt: timestamp('redacted_at', { withTimezone: true }),
    mediaStatus: varchar('media_status', { length: 16 }),
    mediaError: varchar('media_error', { length: 24 }),
    mediaConversationId: uuid('media_conversation_id'),
    mediaOrdinal: integer('media_ordinal'),
    // O registro do arquivo permanece após a limpeza do objeto.
    storedFileId: uuid('stored_file_id').references(() => storedFiles.id, { onDelete: 'restrict' }),
  },
  (table) => [
    unique('whatsapp_inbox_events_connection_message_uq').on(table.connectionId, table.providerMessageId),
    index('whatsapp_inbox_events_processing_idx').on(table.processedAt, table.receivedAt),
    index('whatsapp_inbox_events_sender_transcribed_idx').on(table.connectionId, table.senderId, table.transcribedAt),
    index('whatsapp_inbox_events_retention_idx').on(table.receivedAt).where(sql`${table.redactedAt} IS NULL`),
    // Aliases legados podem ser ambíguos após uma purga. O serviço os reserva e recusa sua resolução.
    index('whatsapp_inbox_events_media_ordinal_idx').on(table.mediaConversationId, table.mediaOrdinal)
      .where(sql`${table.mediaConversationId} IS NOT NULL`),
    foreignKey({
      name: 'whatsapp_inbox_events_media_conversation_fk',
      columns: [table.mediaConversationId],
      foreignColumns: [neroConversations.id],
    }).onDelete('restrict'),
    check('whatsapp_inbox_events_sender_resolution_chk', sql`${table.senderResolution} IN ('PENDING', 'RESOLVED', 'UNRESOLVED') AND ((${table.senderResolution} = 'RESOLVED') = (${table.senderId} IS NOT NULL))`),
    check('whatsapp_inbox_events_redacted_chk', sql`${table.redactedAt} IS NULL OR (${table.messageText} IS NULL AND ${table.payload} = '{}'::jsonb AND ${table.processingError} IS NULL)`),
    check('whatsapp_inbox_events_transcription_chk', sql`${table.transcriptionStatus} IS NULL OR ${table.transcriptionStatus} IN ('DONE', 'EMPTY', 'REJECTED', 'FAILED')`),
    check('whatsapp_inbox_events_media_seconds_chk', sql`${table.mediaSeconds} IS NULL OR ${table.mediaSeconds} >= 0`),
    check('whatsapp_inbox_events_media_status_chk', sql`${table.mediaStatus} IS NULL OR ${table.mediaStatus} IN ('PENDING', 'STORED', 'REJECTED', 'FAILED')`),
    check('whatsapp_inbox_events_media_error_chk', sql`${table.mediaError} IS NULL OR ${table.mediaError} IN ('UNSUPPORTED', 'TOO_LARGE', 'INVALID', 'QUOTA', 'FAILED', 'STORAGE_DISABLED', 'TOO_MANY', 'FORBIDDEN')`),
    check('whatsapp_inbox_events_media_ordinal_chk', sql`
      (${table.mediaConversationId} IS NULL AND ${table.mediaOrdinal} IS NULL)
      OR (${table.mediaConversationId} IS NOT NULL AND ${table.mediaOrdinal} IS NOT NULL AND ${table.mediaOrdinal} > 0)
    `),
    check('whatsapp_inbox_events_stored_file_chk', sql`(${table.storedFileId} IS NOT NULL) = (${table.mediaStatus} IS NOT DISTINCT FROM 'STORED')`),
  ],
);

export type WhatsAppCompanyOption = { companyLinkId: string; companyId: string; name: string };

export const whatsappRequests = pgTable('whatsapp_requests', {
  id: uuid('id').defaultRandom().primaryKey(),
  linkId: uuid('link_id').notNull().references(() => whatsappLinks.id, { onDelete: 'restrict' }),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
  sourceInboxEventId: uuid('source_inbox_event_id').notNull().references(() => whatsappInboxEvents.id, { onDelete: 'restrict' }),
  companyLinkId: uuid('company_link_id'),
  companyId: uuid('company_id'),
  messageText: text('message_text').notNull(),
  selectionCode: varchar('selection_code', { length: 16 }).notNull(),
  options: jsonb('options').$type<WhatsAppCompanyOption[]>().notNull(),
  conversation: jsonb('conversation').$type<unknown[]>().default([]).notNull(),
  status: varchar('status', { length: 24 }).default('AWAITING_COMPANY').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  selectedAt: timestamp('selected_at', { withTimezone: true }),
  redactedAt: timestamp('redacted_at', { withTimezone: true }),
  ...timestamps,
}, (table) => [
  unique('whatsapp_requests_source_event_uq').on(table.sourceInboxEventId),
  unique('whatsapp_requests_selection_code_uq').on(table.selectionCode),
  index('whatsapp_requests_link_state_idx').on(table.linkId, table.status, table.createdAt),
  index('whatsapp_requests_retention_idx').on(table.createdAt).where(sql`${table.redactedAt} IS NULL`),
  foreignKey({ name: 'whatsapp_requests_company_context_fk', columns: [table.companyLinkId, table.linkId, table.companyId, table.userId], foreignColumns: [whatsappLinkCompanies.id, whatsappLinkCompanies.linkId, whatsappLinkCompanies.companyId, whatsappLinkCompanies.userId] }).onDelete('restrict'),
  check('whatsapp_requests_context_chk', sql`(${table.companyLinkId} IS NULL) = (${table.companyId} IS NULL)`),
  check('whatsapp_requests_status_chk', sql`${table.status} IN ('AWAITING_COMPANY', 'AWAITING_REPLY', 'READY', 'PROCESSING', 'COMPLETED', 'CANCELED', 'EXPIRED', 'FAILED')`),
  check('whatsapp_requests_selected_chk', sql`${table.status} NOT IN ('AWAITING_REPLY', 'READY', 'PROCESSING', 'COMPLETED', 'FAILED') OR ${table.companyLinkId} IS NOT NULL`),
]);

export const integrationOutbox = pgTable(
  'integration_outbox',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    topic: varchar('topic', { length: 80 }).notNull(),
    aggregateId: uuid('aggregate_id'),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    state: varchar('state', { length: 16 }).default('PENDING').notNull(),
    attempts: integer('attempts').default(0).notNull(),
    availableAt: timestamp('available_at', { withTimezone: true }).defaultNow().notNull(),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('integration_outbox_dispatch_idx').on(table.state, table.availableAt, table.createdAt),
    check('integration_outbox_state_chk', sql`${table.state} IN ('PENDING', 'PUBLISHED', 'COMPLETED', 'FAILED')`),
    check('integration_outbox_attempts_chk', sql`${table.attempts} >= 0`),
  ],
);

export const whatsappOutboundMessages = pgTable(
  'whatsapp_outbound_messages',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    connectionId: uuid('connection_id').notNull().references(() => whatsappConnections.id, { onDelete: 'restrict' }),
    linkId: uuid('link_id').references(() => whatsappLinks.id, { onDelete: 'restrict' }),
    companyId: uuid('company_id').references(() => companies.id, { onDelete: 'restrict' }),
    companyLinkId: uuid('company_link_id').references(() => whatsappLinkCompanies.id, { onDelete: 'restrict' }),
    requestId: uuid('request_id').references(() => whatsappRequests.id, { onDelete: 'restrict' }),
    conversationId: uuid('conversation_id').references(() => neroConversations.id, { onDelete: 'restrict' }),
    interactive: jsonb('interactive').$type<{ buttons: { id: string; title: string }[] }>(),
    // Meta guarda `{ mediaId, fileName }`; WAHA guarda a referência do PDF preparado (bytes só em `whatsapp_waha_pdf_staging`).
    document: jsonb('document').$type<{ mediaId: string; fileName: string } | { kind: 'WAHA_STAGED'; stagingId: string; fileName: string; mimeType?: 'application/pdf' | 'application/zip' | 'application/xml' }>(),
    recipientId: varchar('recipient_id', { length: 80 }).notNull(),
    // Endereço de resposta do transporte (WAHA) e geração da ativação em que a saída nasceu.
    chatId: varchar('chat_id', { length: 120 }),
    activationId: uuid('activation_id'),
    // Horário original da entrada WAHA que originou a resposta: o prazo de entrega conta daqui, não do enfileiramento.
    originAt: timestamp('origin_at', { withTimezone: true }),
    // Proposta do Nero que esta saída apresenta (WAHA: a referência de confirmação vai no texto). Referência interna, sem UUID na conversa.
    assistantActionId: uuid('assistant_action_id').references(() => assistantActions.id, { onDelete: 'restrict' }),
    messageType: varchar('message_type', { length: 24 }).default('TEXT').notNull(),
    body: text('body').notNull(),
    logicalKey: varchar('logical_key', { length: 160 }).notNull(),
    providerMessageId: varchar('provider_message_id', { length: 256 }),
    status: varchar('status', { length: 20 }).default('QUEUED').notNull(),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    readAt: timestamp('read_at', { withTimezone: true }),
    failedAt: timestamp('failed_at', { withTimezone: true }),
    failureReason: text('failure_reason'),
    redactedAt: timestamp('redacted_at', { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    unique('whatsapp_outbound_messages_logical_key_uq').on(table.logicalKey),
    uniqueIndex('whatsapp_outbound_messages_provider_id_uq').on(table.connectionId, table.providerMessageId)
      .where(sql`${table.providerMessageId} IS NOT NULL`),
    index('whatsapp_outbound_messages_link_date_idx').on(table.linkId, table.createdAt),
    index('whatsapp_outbound_messages_retention_idx').on(table.createdAt).where(sql`${table.redactedAt} IS NULL`),
    index('whatsapp_outbound_messages_action_idx').on(table.assistantActionId).where(sql`${table.assistantActionId} IS NOT NULL`),
    check('whatsapp_outbound_messages_type_chk', sql`${table.messageType} IN ('TEXT', 'TEMPLATE', 'DOCUMENT', 'INTERACTIVE', 'POLL')`),
    // Enquete de proposta (WAHA): precisa da proposta, do chat de resposta, da conversa e do vínculo.
    check('whatsapp_outbound_messages_poll_chk', sql`${table.messageType} <> 'POLL' OR (${table.assistantActionId} IS NOT NULL AND ${table.chatId} IS NOT NULL AND ${table.conversationId} IS NOT NULL AND ${table.linkId} IS NOT NULL)`),
    check('whatsapp_outbound_messages_interactive_chk', sql`(${table.messageType} = 'INTERACTIVE') = (${table.interactive} IS NOT NULL)`),
    check('whatsapp_outbound_messages_document_chk', sql`(${table.messageType} = 'DOCUMENT') = (${table.document} IS NOT NULL)`),
    check('whatsapp_outbound_messages_document_context_chk', sql`${table.messageType} <> 'DOCUMENT' OR (${table.linkId} IS NOT NULL AND ${table.companyId} IS NOT NULL AND ${table.companyLinkId} IS NOT NULL AND ${table.conversationId} IS NOT NULL)`),
    check('whatsapp_outbound_messages_status_chk', sql`${table.status} IN ('QUEUED', 'SENDING', 'SENT', 'DELIVERED', 'READ', 'FAILED', 'CANCELED', 'UNKNOWN')`),
    check('whatsapp_outbound_messages_body_chk', sql`length(btrim(${table.body})) > 0`),
  ],
);

export const whatsappSendAttempts = pgTable(
  'whatsapp_send_attempts',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    outboundMessageId: uuid('outbound_message_id').notNull().references(() => whatsappOutboundMessages.id, { onDelete: 'restrict' }),
    attempt: integer('attempt').notNull(),
    httpStatus: integer('http_status'),
    providerErrorCode: varchar('provider_error_code', { length: 80 }),
    errorMessage: text('error_message'),
    attemptedAt: timestamp('attempted_at', { withTimezone: true }).defaultNow().notNull(),
    // Tentativa durável do WAHA: dono e início gravados antes da chamada HTTP; `outcome` nulo = sem desfecho (pendente ou ambígua).
    ownerId: uuid('owner_id'),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    outcome: varchar('outcome', { length: 16 }),
    providerMessageId: varchar('provider_message_id', { length: 256 }),
  },
  (table) => [
    unique('whatsapp_send_attempts_message_attempt_uq').on(table.outboundMessageId, table.attempt),
    // No máximo uma tentativa durável sem desfecho por saída: a barreira do banco para o claim único.
    uniqueIndex('whatsapp_send_attempts_pending_uq').on(table.outboundMessageId).where(sql`${table.ownerId} IS NOT NULL AND ${table.outcome} IS NULL`),
    index('whatsapp_send_attempts_reconcile_idx').on(table.startedAt).where(sql`${table.ownerId} IS NOT NULL AND ${table.outcome} IS NULL`),
    check('whatsapp_send_attempts_attempt_chk', sql`${table.attempt} > 0`),
    check('whatsapp_send_attempts_outcome_chk', sql`${table.outcome} IS NULL OR ${table.outcome} IN ('ACCEPTED', 'REJECTED', 'UNKNOWN', 'NOT_SENT')`),
    check('whatsapp_send_attempts_owner_chk', sql`(${table.ownerId} IS NULL) = (${table.startedAt} IS NULL)`),
  ],
);

/**
 * PDF de relatório preparado para o envio WAHA: bytes criptografados (AES-256-GCM) só pelo tempo da saída. `payload` nulo
 * = bytes apagados (desfecho, expiração ou órfão); a linha vira só uma marca até a limpeza. `size_bytes` é o tamanho em
 * claro e entra na reserva de capacidade do ambiente enquanto os bytes existirem.
 */
export const whatsappWahaPdfStaging = pgTable(
  'whatsapp_waha_pdf_staging',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    environment: varchar('environment', { length: 16 }).notNull(),
    connectionId: uuid('connection_id').notNull().references(() => whatsappConnections.id, { onDelete: 'restrict' }),
    // Geração da ativação em que o PDF foi preparado (versão, sem FK).
    activationId: uuid('activation_id').notNull(),
    companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'restrict' }),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
    linkId: uuid('link_id').notNull().references(() => whatsappLinks.id, { onDelete: 'restrict' }),
    conversationId: uuid('conversation_id').notNull().references(() => neroConversations.id, { onDelete: 'restrict' }),
    // Saída que consome este PDF: associação única, gravada no mesmo commit da saída e da outbox.
    outboundMessageId: uuid('outbound_message_id').references(() => whatsappOutboundMessages.id, { onDelete: 'restrict' }),
    payload: bytea('payload'),
    sizeBytes: integer('size_bytes').notNull(),
    formatVersion: smallint('format_version').default(1).notNull(),
    keyId: varchar('key_id', { length: 64 }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    clearedAt: timestamp('cleared_at', { withTimezone: true }),
    clearedReason: varchar('cleared_reason', { length: 24 }),
  },
  (table) => [
    uniqueIndex('whatsapp_waha_pdf_staging_outbound_uq').on(table.outboundMessageId).where(sql`${table.outboundMessageId} IS NOT NULL`),
    index('whatsapp_waha_pdf_staging_live_idx').on(table.environment, table.expiresAt).where(sql`${table.payload} IS NOT NULL`),
    index('whatsapp_waha_pdf_staging_cleared_idx').on(table.clearedAt).where(sql`${table.clearedAt} IS NOT NULL`),
    check('whatsapp_waha_pdf_staging_size_chk', sql`${table.sizeBytes} > 0 AND ${table.sizeBytes} <= 26214400`),
    check('whatsapp_waha_pdf_staging_cleared_chk', sql`(${table.payload} IS NULL) = (${table.clearedAt} IS NOT NULL)`),
    check('whatsapp_waha_pdf_staging_environment_chk', sql`${table.environment} IN ('DEVELOPMENT', 'PRODUCTION')`),
  ],
);

export const whatsappStatusEvents = pgTable(
  'whatsapp_status_events',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    connectionId: uuid('connection_id').notNull().references(() => whatsappConnections.id, { onDelete: 'restrict' }),
    providerMessageId: varchar('provider_message_id', { length: 256 }).notNull(),
    activationId: uuid('activation_id'),
    status: varchar('status', { length: 20 }).notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('whatsapp_status_events_message_status_date_uq').on(table.connectionId, table.providerMessageId, table.status, table.occurredAt),
    index('whatsapp_status_events_message_idx').on(table.connectionId, table.providerMessageId),
  ],
);

export const assistantRuns = pgTable(
  'assistant_runs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    inboxEventId: uuid('inbox_event_id').notNull().references(() => whatsappInboxEvents.id, { onDelete: 'restrict' }),
    linkId: uuid('link_id').notNull().references(() => whatsappLinks.id, { onDelete: 'restrict' }),
    // Nulo com mais de uma empresa elegível: a trilha por empresa fica em assistant_actions.
    companyId: uuid('company_id').references(() => companies.id, { onDelete: 'restrict' }),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
    companyLinkId: uuid('company_link_id').references(() => whatsappLinkCompanies.id, { onDelete: 'restrict' }),
    requestId: uuid('request_id').references(() => whatsappRequests.id, { onDelete: 'restrict' }),
    provider: varchar('provider', { length: 24 }).default('OPENAI').notNull(),
    model: varchar('model', { length: 80 }).notNull(),
    status: varchar('status', { length: 20 }).default('RUNNING').notNull(),
    toolCallCount: integer('tool_call_count').default(0).notNull(),
    responseText: text('response_text'),
    inputTokens: integer('input_tokens'),
    outputTokens: integer('output_tokens'),
    errorCode: varchar('error_code', { length: 80 }),
    errorMessage: text('error_message'),
    startedAt: timestamp('started_at', { withTimezone: true }).defaultNow().notNull(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    redactedAt: timestamp('redacted_at', { withTimezone: true }),
  },
  (table) => [
    unique('assistant_runs_inbox_event_uq').on(table.inboxEventId),
    index('assistant_runs_company_date_idx').on(table.companyId, table.startedAt),
    index('assistant_runs_retention_idx').on(table.startedAt).where(sql`${table.redactedAt} IS NULL`),
    check('assistant_runs_redacted_chk', sql`${table.redactedAt} IS NULL OR (${table.responseText} IS NULL AND ${table.errorMessage} IS NULL)`),
    foreignKey({
      name: 'assistant_runs_company_user_fk',
      columns: [table.companyId, table.userId],
      foreignColumns: [companyUsers.companyId, companyUsers.userId],
    }).onDelete('restrict'),
    check('assistant_runs_status_chk', sql`${table.status} IN ('RUNNING', 'COMPLETED', 'FAILED')`),
    check('assistant_runs_tokens_chk', sql`(${table.inputTokens} IS NULL OR ${table.inputTokens} >= 0) AND (${table.outputTokens} IS NULL OR ${table.outputTokens} >= 0)`),
  ],
);

export type NeroProposedOperation = { tool: string; args: Record<string, unknown> };

export const assistantActions = pgTable(
  'assistant_actions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    assistantRunId: uuid('assistant_run_id').notNull().references(() => assistantRuns.id, { onDelete: 'restrict' }),
    companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'restrict' }),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
    toolName: varchar('tool_name', { length: 80 }).notNull(),
    riskLevel: varchar('risk_level', { length: 16 }).default('READ').notNull(),
    status: varchar('status', { length: 24 }).default('REQUESTED').notNull(),
    arguments: jsonb('arguments').$type<Record<string, unknown>>().notNull(),
    result: jsonb('result').$type<Record<string, unknown>>(),
    confirmationTokenHash: char('confirmation_token_hash', { length: 64 }),
    confirmationExpiresAt: timestamp('confirmation_expires_at', { withTimezone: true }),
    confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
    executedAt: timestamp('executed_at', { withTimezone: true }),
    conversationId: uuid('conversation_id').references(() => neroConversations.id, { onDelete: 'restrict' }),
    operations: jsonb('operations').$type<NeroProposedOperation[]>(),
    summaryText: text('summary_text'),
    summaryHash: char('summary_hash', { length: 64 }),
    failure: jsonb('failure').$type<Record<string, unknown>>(),
    lastError: text('last_error'),
    redactedAt: timestamp('redacted_at', { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    index('assistant_actions_conversation_status_idx').on(table.conversationId, table.status),
    uniqueIndex('assistant_actions_conversation_company_pending_uq').on(table.conversationId, table.companyId).where(sql`${table.status} = 'AWAITING_CONFIRMATION' AND ${table.conversationId} IS NOT NULL`),
    index('assistant_actions_run_idx').on(table.assistantRunId, table.createdAt),
    index('assistant_actions_confirmation_idx').on(table.confirmationTokenHash, table.confirmationExpiresAt),
    // Hash da referência de confirmação WAHA: único enquanto a linha da ação existir (a retenção só limpa argumentos e resumo).
    uniqueIndex('assistant_actions_confirmation_hash_uq').on(table.confirmationTokenHash).where(sql`${table.confirmationTokenHash} IS NOT NULL`),
    index('assistant_actions_retention_idx').on(table.createdAt).where(sql`${table.redactedAt} IS NULL`),
    check('assistant_actions_redacted_chk', sql`${table.redactedAt} IS NULL OR (${table.arguments} = '{}'::jsonb AND ${table.operations} IS NULL)`),
    foreignKey({
      name: 'assistant_actions_company_user_fk',
      columns: [table.companyId, table.userId],
      foreignColumns: [companyUsers.companyId, companyUsers.userId],
    }).onDelete('restrict'),
    check('assistant_actions_risk_chk', sql`${table.riskLevel} IN ('READ', 'WRITE', 'SENSITIVE')`),
    check('assistant_actions_status_chk', sql`${table.status} IN ('REQUESTED', 'AWAITING_CONFIRMATION', 'CONFIRMED', 'EXECUTED', 'REJECTED', 'FAILED', 'EXPIRED', 'SUPERSEDED')`),
  ],
);

/**
 * Acompanhamento de uma operação fiscal confirmada pelo Nero (Spec Nero NFS-e D17). Gravado no commit da confirmação; o varredor do
 * worker lê o desfecho, avisa no WhatsApp e encerra. Sem telefone nem chat: o endereço vem da entrada de origem (D18).
 */
export const neroNfseFollowups = pgTable('nero_nfse_followups', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull(),
  userId: uuid('user_id').notNull(),
  assistantActionId: uuid('assistant_action_id').notNull().references(() => assistantActions.id, { onDelete: 'cascade' }),
  linkId: uuid('link_id').notNull(),
  companyLinkId: uuid('company_link_id').notNull(),
  conversationId: uuid('conversation_id').notNull(),
  originInboxEventId: uuid('origin_inbox_event_id').notNull().references(() => whatsappInboxEvents.id, { onDelete: 'cascade' }),
  kind: varchar('kind', { length: 16 }).notNull(),
  emissionRequestId: uuid('emission_request_id'),
  documentEventId: uuid('document_event_id'),
  status: varchar('status', { length: 16 }).default('PENDING').notNull(),
  outcome: varchar('outcome', { length: 24 }),
  waitingNoticeAt: timestamp('waiting_notice_at', { withTimezone: true }),
  closedAt: timestamp('closed_at', { withTimezone: true }),
  failures: smallint('failures').default(0).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  foreignKey({ name: 'nero_nfse_followups_emission_fk', columns: [t.companyId, t.emissionRequestId], foreignColumns: [nfseEmissionRequests.companyId, nfseEmissionRequests.id] }).onDelete('restrict'),
  foreignKey({ name: 'nero_nfse_followups_event_fk', columns: [t.companyId, t.documentEventId], foreignColumns: [nfseDocumentEvents.companyId, nfseDocumentEvents.id] }).onDelete('restrict'),
  unique('nero_nfse_followups_emission_uq').on(t.emissionRequestId),
  unique('nero_nfse_followups_event_uq').on(t.documentEventId),
  index('nero_nfse_followups_pending_idx').on(t.createdAt).where(sql`${t.status} = 'PENDING'`),
  check('nero_nfse_followups_kind_chk', sql`${t.kind} IN ('ISSUE', 'SUBSTITUTION', 'CANCELLATION')`),
  check('nero_nfse_followups_target_chk', sql`(${t.kind} = 'CANCELLATION' AND ${t.documentEventId} IS NOT NULL AND ${t.emissionRequestId} IS NULL) OR (${t.kind} IN ('ISSUE', 'SUBSTITUTION') AND ${t.emissionRequestId} IS NOT NULL AND ${t.documentEventId} IS NULL)`),
  check('nero_nfse_followups_status_chk', sql`${t.status} IN ('PENDING', 'DONE', 'EXPIRED', 'CANCELED')`),
  check('nero_nfse_followups_closed_chk', sql`(${t.status} = 'PENDING') = (${t.closedAt} IS NULL)`),
  check('nero_nfse_followups_outcome_chk', sql`${t.outcome} IS NULL OR ${t.outcome} IN ('AUTHORIZED', 'PARTIAL', 'REJECTED', 'CANCELLED', 'CANCEL_REJECTED', 'EXPIRED', 'ACCESS_REVOKED', 'FAILED')`),
  check('nero_nfse_followups_failures_chk', sql`${t.failures} >= 0`),
]);

export const crmContacts = pgTable('crm_contacts', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'restrict' }),
  name: varchar('name', { length: 200 }).notNull(),
  organizationName: varchar('organization_name', { length: 200 }),
  email: varchar('email', { length: 254 }),
  phone: varchar('phone', { length: 64 }),
  phoneKey: varchar('phone_key', { length: 32 }),
  taxId: varchar('tax_id', { length: 14 }),
  taxIdKind: varchar('tax_id_kind', { length: 2 }),
  notes: text('notes'),
  assignedUserId: uuid('assigned_user_id'),
  customerId: uuid('customer_id'),
  createdByUserId: uuid('created_by_user_id'),
  ...crmMaintenance,
}, (t) => [
  unique('crm_contacts_company_id_uq').on(t.companyId, t.id),
  foreignKey({ name: 'crm_contacts_customer_fk', columns: [t.companyId, t.customerId], foreignColumns: [customers.companyId, customers.id] }).onDelete('restrict'),
  foreignKey({ name: 'crm_contacts_assignee_fk', columns: [t.companyId, t.assignedUserId], foreignColumns: [companyUsers.companyId, companyUsers.userId] }).onDelete('restrict'),
  foreignKey({ name: 'crm_contacts_creator_fk', columns: [t.companyId, t.createdByUserId], foreignColumns: [companyUsers.companyId, companyUsers.userId] }).onDelete('restrict'),
  check('crm_contacts_name_chk', sql`length(btrim(${t.name})) > 0`),
  check('crm_contacts_version_chk', sql`${t.version} >= 1`),
  check('crm_contacts_tax_chk', sql`(${t.taxId} IS NULL AND ${t.taxIdKind} IS NULL) OR (${t.taxId} IS NOT NULL AND ${t.taxIdKind} IS NOT NULL AND ((${t.taxIdKind} = 'PF' AND ${t.taxId} ~ '^[0-9]{11}$') OR (${t.taxIdKind} = 'PJ' AND ${t.taxId} ~ '^[A-Z0-9]{12}[0-9]{2}$')))`),
  check('crm_contacts_email_chk', sql`${t.email} IS NULL OR ${t.email} = lower(btrim(${t.email}))`),
  check('crm_contacts_notes_chk', sql`${t.notes} IS NULL OR length(${t.notes}) <= 10000`),
  index('crm_contacts_list_idx').on(t.companyId, t.createdAt.desc(), t.id.desc()),
  index('crm_contacts_assignee_idx').on(t.companyId, t.assignedUserId, t.createdAt.desc(), t.id.desc()),
  index('crm_contacts_email_idx').on(t.companyId, t.email).where(sql`${t.email} IS NOT NULL`),
  index('crm_contacts_phone_idx').on(t.companyId, t.phoneKey).where(sql`${t.phoneKey} IS NOT NULL`),
  index('crm_contacts_tax_idx').on(t.companyId, t.taxId).where(sql`${t.taxId} IS NOT NULL`),
]);

export const crmPipelines = pgTable('crm_pipelines', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'restrict' }),
  name: varchar('name', { length: 120 }).notNull(),
  isDefault: boolean('is_default').default(false).notNull(),
  createdByUserId: uuid('created_by_user_id'),
  ...crmMaintenance,
}, (t) => [
  unique('crm_pipelines_company_id_uq').on(t.companyId, t.id),
  foreignKey({ name: 'crm_pipelines_creator_fk', columns: [t.companyId, t.createdByUserId], foreignColumns: [companyUsers.companyId, companyUsers.userId] }).onDelete('restrict'),
  check('crm_pipelines_name_chk', sql`length(btrim(${t.name})) > 0`),
  check('crm_pipelines_version_chk', sql`${t.version} >= 1`),
  uniqueIndex('crm_pipelines_default_uq').on(t.companyId).where(sql`${t.isDefault} AND ${t.archivedAt} IS NULL`),
]);

export const crmPipelineStages = pgTable('crm_pipeline_stages', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'restrict' }),
  pipelineId: uuid('pipeline_id').notNull(),
  name: varchar('name', { length: 120 }).notNull(),
  position: integer('position').notNull(),
  isEntry: boolean('is_entry').default(false).notNull(),
  ...crmMaintenance,
}, (t) => [
  unique('crm_stages_company_id_uq').on(t.companyId, t.id),
  unique('crm_stages_pipeline_id_uq').on(t.companyId, t.pipelineId, t.id),
  foreignKey({ name: 'crm_stages_pipeline_fk', columns: [t.companyId, t.pipelineId], foreignColumns: [crmPipelines.companyId, crmPipelines.id] }).onDelete('restrict'),
  check('crm_stages_name_chk', sql`length(btrim(${t.name})) > 0`),
  check('crm_stages_position_chk', sql`${t.position} > 0`),
  check('crm_stages_version_chk', sql`${t.version} >= 1`),
  index('crm_stages_order_idx').on(t.companyId, t.pipelineId, t.position, t.id),
  uniqueIndex('crm_stages_entry_uq').on(t.companyId, t.pipelineId).where(sql`${t.isEntry} AND ${t.archivedAt} IS NULL`),
]);

export const crmForms = pgTable('crm_forms', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'restrict' }),
  name: varchar('name', { length: 200 }).notNull(),
  slug: varchar('slug', { length: 60 }).notNull(),
  publicTitle: varchar('public_title', { length: 200 }),
  description: varchar('description', { length: 1000 }),
  fields: jsonb('fields').$type<Record<string, unknown>[]>().notNull(),
  thankYouMessage: varchar('thank_you_message', { length: 500 }),
  privacyPolicyUrl: varchar('privacy_policy_url', { length: 500 }),
  status: varchar('status', { length: 10 }).default('ACTIVE').notNull(),
  createdByUserId: uuid('created_by_user_id'),
  updatedByUserId: uuid('updated_by_user_id'),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
  deletedByUserId: uuid('deleted_by_user_id'),
  commandNamespace: varchar('command_namespace', { length: 160 }).notNull(),
  idempotencyKey: varchar('idempotency_key', { length: 128 }).notNull(),
  requestHash: char('request_hash', { length: 64 }).notNull(),
  ...timestamps,
  version: integer('version').default(1).notNull(),
}, (t) => [
  unique('crm_forms_company_id_uq').on(t.companyId, t.id),
  unique('crm_forms_slug_uq').on(t.slug),
  unique('crm_forms_command_uq').on(t.companyId, t.commandNamespace, t.idempotencyKey),
  foreignKey({ name: 'crm_forms_creator_fk', columns: [t.companyId, t.createdByUserId], foreignColumns: [companyUsers.companyId, companyUsers.userId] }).onDelete('restrict'),
  foreignKey({ name: 'crm_forms_updater_fk', columns: [t.companyId, t.updatedByUserId], foreignColumns: [companyUsers.companyId, companyUsers.userId] }).onDelete('restrict'),
  foreignKey({ name: 'crm_forms_deleter_fk', columns: [t.companyId, t.deletedByUserId], foreignColumns: [companyUsers.companyId, companyUsers.userId] }).onDelete('restrict'),
  check('crm_forms_name_chk', sql`length(btrim(${t.name})) > 0`),
  check('crm_forms_slug_chk', sql`${t.slug} ~ '^[a-z0-9][a-z0-9-]{1,58}[a-z0-9]$'`),
  check('crm_forms_fields_chk', sql`jsonb_typeof(${t.fields}) = 'array'`),
  check('crm_forms_status_chk', sql`${t.status} IN ('ACTIVE','INACTIVE')`),
  check('crm_forms_privacy_url_chk', sql`${t.privacyPolicyUrl} IS NULL OR ${t.privacyPolicyUrl} LIKE 'https://%'`),
  check('crm_forms_deleted_chk', sql`(${t.deletedAt} IS NULL) = (${t.deletedByUserId} IS NULL)`),
  check('crm_forms_version_chk', sql`${t.version} >= 1`),
  check('crm_forms_key_chk', sql`length(btrim(${t.idempotencyKey})) > 0 AND ${t.requestHash} ~ '^[a-f0-9]{64}$'`),
  index('crm_forms_list_idx').on(t.companyId, t.updatedAt.desc(), t.id.desc()).where(sql`${t.deletedAt} IS NULL`),
]);

export const crmLeadEntries = pgTable('crm_lead_entries', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'restrict' }),
  contactId: uuid('contact_id').notNull(),
  captureKind: varchar('capture_kind', { length: 20 }).notNull(),
  sourceLabel: varchar('source_label', { length: 120 }),
  sourceNamespace: varchar('source_namespace', { length: 160 }),
  sourceEventId: varchar('source_event_id', { length: 200 }),
  sourceFormReference: varchar('source_form_reference', { length: 200 }),
  externalCampaignId: varchar('external_campaign_id', { length: 200 }),
  externalAdId: varchar('external_ad_id', { length: 200 }),
  utmSource: varchar('utm_source', { length: 200 }),
  utmMedium: varchar('utm_medium', { length: 200 }),
  utmCampaign: varchar('utm_campaign', { length: 200 }),
  utmContent: varchar('utm_content', { length: 200 }),
  utmTerm: varchar('utm_term', { length: 200 }),
  primaryServiceId: uuid('primary_service_id'),
  submittedContact: jsonb('submitted_contact').$type<Record<string, unknown>>().notNull(),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).defaultNow().notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).defaultNow().notNull(),
  actorUserId: uuid('actor_user_id'),
  commandNamespace: varchar('command_namespace', { length: 160 }).notNull(),
  idempotencyKey: varchar('idempotency_key', { length: 128 }).notNull(),
  requestHash: char('request_hash', { length: 64 }).notNull(),
  formId: uuid('form_id'),
  formResponse: jsonb('form_response').$type<Record<string, unknown>>(),
}, (t) => [
  unique('crm_entries_company_id_uq').on(t.companyId, t.id),
  unique('crm_entries_contact_id_uq').on(t.companyId, t.contactId, t.id),
  unique('crm_entries_command_uq').on(t.companyId, t.commandNamespace, t.idempotencyKey),
  uniqueIndex('crm_entries_event_uq').on(t.companyId, t.sourceNamespace, t.sourceEventId).where(sql`${t.sourceNamespace} IS NOT NULL AND ${t.sourceEventId} IS NOT NULL`),
  foreignKey({ name: 'crm_entries_contact_fk', columns: [t.companyId, t.contactId], foreignColumns: [crmContacts.companyId, crmContacts.id] }).onDelete('restrict'),
  foreignKey({ name: 'crm_entries_service_fk', columns: [t.companyId, t.primaryServiceId], foreignColumns: [services.companyId, services.id] }).onDelete('restrict'),
  foreignKey({ name: 'crm_entries_actor_fk', columns: [t.companyId, t.actorUserId], foreignColumns: [companyUsers.companyId, companyUsers.userId] }).onDelete('restrict'),
  foreignKey({ name: 'crm_entries_form_fk', columns: [t.companyId, t.formId], foreignColumns: [crmForms.companyId, crmForms.id] }).onDelete('restrict'),
  check('crm_entries_capture_chk', sql`${t.captureKind} IN ('MANUAL','FORM','META_ADS','GOOGLE_ADS','IMPORT','NERO','API')`),
  check('crm_entries_event_chk', sql`(${t.sourceNamespace} IS NULL) = (${t.sourceEventId} IS NULL)`),
  check('crm_entries_key_chk', sql`length(btrim(${t.idempotencyKey})) > 0 AND length(btrim(${t.commandNamespace})) > 0 AND ${t.requestHash} ~ '^[a-f0-9]{64}$'`),
  check('crm_entries_snapshot_chk', sql`jsonb_typeof(${t.submittedContact}) = 'object'`),
  check('crm_entries_form_kind_chk', sql`${t.formId} IS NULL OR ${t.captureKind} = 'FORM'`),
  check('crm_entries_form_response_chk', sql`(${t.formId} IS NULL) = (${t.formResponse} IS NULL) AND (${t.formResponse} IS NULL OR jsonb_typeof(${t.formResponse}) = 'object')`),
  index('crm_entries_contact_idx').on(t.companyId, t.contactId, t.receivedAt.desc(), t.id.desc()),
  index('crm_entries_form_idx').on(t.companyId, t.formId, t.receivedAt.desc(), t.id.desc()).where(sql`${t.formId} IS NOT NULL`),
  index('crm_entries_date_idx').on(t.companyId, t.receivedAt.desc(), t.id.desc()),
  index('crm_entries_source_idx').on(t.companyId, sql`lower(btrim(${t.utmSource}))`).where(sql`${t.utmSource} IS NOT NULL`),
  index('crm_entries_medium_idx').on(t.companyId, sql`lower(btrim(${t.utmMedium}))`).where(sql`${t.utmMedium} IS NOT NULL`),
  index('crm_entries_campaign_idx').on(t.companyId, sql`lower(btrim(${t.utmCampaign}))`).where(sql`${t.utmCampaign} IS NOT NULL`),
]);

export const crmOpportunities = pgTable('crm_opportunities', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'restrict' }),
  contactId: uuid('contact_id').notNull(),
  originEntryId: uuid('origin_entry_id').notNull(),
  pipelineId: uuid('pipeline_id').notNull(),
  stageId: uuid('stage_id').notNull(),
  title: varchar('title', { length: 200 }).notNull(),
  primaryServiceId: uuid('primary_service_id'),
  commercialStatus: varchar('commercial_status', { length: 20 }).default('NEW').notNull(),
  assignedUserId: uuid('assigned_user_id'),
  reasonCode: varchar('reason_code', { length: 40 }),
  reasonText: varchar('reason_text', { length: 1000 }),
  closedAt: timestamp('closed_at', { withTimezone: true }),
  lastActivityAt: timestamp('last_activity_at', { withTimezone: true }).defaultNow().notNull(),
  createdByUserId: uuid('created_by_user_id'),
  ...crmMaintenance,
}, (t) => [
  unique('crm_opportunities_company_id_uq').on(t.companyId, t.id),
  unique('crm_opportunities_contact_id_uq').on(t.companyId, t.contactId, t.id),
  unique('crm_opportunities_entry_uq').on(t.companyId, t.originEntryId),
  foreignKey({ name: 'crm_opportunities_contact_fk', columns: [t.companyId, t.contactId], foreignColumns: [crmContacts.companyId, crmContacts.id] }).onDelete('restrict'),
  foreignKey({ name: 'crm_opportunities_entry_fk', columns: [t.companyId, t.contactId, t.originEntryId], foreignColumns: [crmLeadEntries.companyId, crmLeadEntries.contactId, crmLeadEntries.id] }).onDelete('restrict'),
  foreignKey({ name: 'crm_opportunities_stage_fk', columns: [t.companyId, t.pipelineId, t.stageId], foreignColumns: [crmPipelineStages.companyId, crmPipelineStages.pipelineId, crmPipelineStages.id] }).onDelete('restrict'),
  foreignKey({ name: 'crm_opportunities_service_fk', columns: [t.companyId, t.primaryServiceId], foreignColumns: [services.companyId, services.id] }).onDelete('restrict'),
  foreignKey({ name: 'crm_opportunities_assignee_fk', columns: [t.companyId, t.assignedUserId], foreignColumns: [companyUsers.companyId, companyUsers.userId] }).onDelete('restrict'),
  foreignKey({ name: 'crm_opportunities_creator_fk', columns: [t.companyId, t.createdByUserId], foreignColumns: [companyUsers.companyId, companyUsers.userId] }).onDelete('restrict'),
  check('crm_opportunities_title_chk', sql`length(btrim(${t.title})) > 0`),
  check('crm_opportunities_version_chk', sql`${t.version} >= 1`),
  check('crm_opportunities_status_chk', sql`${t.commercialStatus} IN ('NEW','CONTACTING','QUALIFIED','DISQUALIFIED','LOST','WON')`),
  check('crm_opportunities_closed_chk', sql`(${t.commercialStatus} IN ('WON','LOST','DISQUALIFIED')) = (${t.closedAt} IS NOT NULL)`),
  check('crm_opportunities_reason_chk', sql`${t.commercialStatus} IN ('LOST','DISQUALIFIED') OR (${t.reasonCode} IS NULL AND ${t.reasonText} IS NULL)`),
  index('crm_opportunities_contact_idx').on(t.companyId, t.contactId, t.createdAt.desc(), t.id.desc()),
  index('crm_opportunities_column_idx').on(t.companyId, t.pipelineId, t.stageId, t.createdAt.desc(), t.id.desc()),
  index('crm_opportunities_assignee_idx').on(t.companyId, t.assignedUserId, t.commercialStatus, t.createdAt.desc(), t.id.desc()),
  index('crm_opportunities_status_idx').on(t.companyId, t.commercialStatus, t.lastActivityAt, t.id),
]);

export const crmSettings = pgTable('crm_settings', {
  companyId: uuid('company_id').primaryKey().references(() => companies.id, { onDelete: 'restrict' }),
  defaultReminderMinutes: integer('default_reminder_minutes').default(30),
  conflictPolicy: varchar('conflict_policy', { length: 16 }).default('WARN').notNull(),
  proposalSentStageId: uuid('proposal_sent_stage_id'),
  ...timestamps,
  version: integer('version').default(1).notNull(),
}, (t) => [
  foreignKey({ name: 'crm_settings_proposal_stage_fk', columns: [t.companyId, t.proposalSentStageId], foreignColumns: [crmPipelineStages.companyId, crmPipelineStages.id] }).onDelete('restrict'),
  check('crm_settings_reminder_chk', sql`${t.defaultReminderMinutes} IS NULL OR (${t.defaultReminderMinutes} >= 0 AND ${t.defaultReminderMinutes} <= 10080)`),
  check('crm_settings_conflict_policy_chk', sql`${t.conflictPolicy} IN ('WARN','ALLOW')`),
  check('crm_settings_version_chk', sql`${t.version} >= 1`),
]);

/** Automações da empresa (Spec Configurações). Linha opcional: sem linha, valem os padrões das colunas. */
export const companySettings = pgTable('company_settings', {
  companyId: uuid('company_id').primaryKey().references(() => companies.id, { onDelete: 'restrict' }),
  cancelSaleOnNfseCancel: boolean('cancel_sale_on_nfse_cancel').default(false).notNull(),
  accountantXmlAutoSend: boolean('accountant_xml_auto_send').default(true).notNull(),
  crmStatusAutomation: boolean('crm_status_automation').default(true).notNull(),
  version: integer('version').default(1).notNull(),
  updatedByUserId: uuid('updated_by_user_id').references(() => users.id, { onDelete: 'restrict' }),
  ...timestamps,
}, (t) => [
  check('company_settings_version_chk', sql`${t.version} >= 1`),
]);

export const crmMeetings = pgTable('crm_meetings', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'restrict' }),
  contactId: uuid('contact_id').notNull(),
  opportunityId: uuid('opportunity_id'),
  assignedUserId: uuid('assigned_user_id').notNull(),
  startsAt: timestamp('starts_at', { withTimezone: true }).notNull(),
  endsAt: timestamp('ends_at', { withTimezone: true }).notNull(),
  timezone: varchar('timezone', { length: 64 }).notNull(),
  meetingUrl: varchar('meeting_url', { length: 2000 }),
  status: varchar('status', { length: 20 }).default('SCHEDULED').notNull(),
  outcomeNotes: text('outcome_notes'),
  nextSteps: text('next_steps'),
  cancellationReason: varchar('cancellation_reason', { length: 1000 }),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  canceledAt: timestamp('canceled_at', { withTimezone: true }),
  createdByUserId: uuid('created_by_user_id').notNull(),
  commandNamespace: varchar('command_namespace', { length: 160 }).default('crm.meetings.create').notNull(),
  idempotencyKey: varchar('idempotency_key', { length: 128 }).notNull(),
  requestHash: char('request_hash', { length: 64 }).notNull(),
  creationResult: jsonb('creation_result').$type<Record<string, unknown>>().default({}).notNull(),
  scheduleRevision: integer('schedule_revision').default(1).notNull(),
  ...crmMaintenance,
}, (t) => [
  unique('crm_meetings_company_id_uq').on(t.companyId, t.id),
  unique('crm_meetings_contact_id_uq').on(t.companyId, t.contactId, t.id),
  unique('crm_meetings_command_uq').on(t.companyId, t.commandNamespace, t.idempotencyKey),
  foreignKey({ name: 'crm_meetings_contact_fk', columns: [t.companyId, t.contactId], foreignColumns: [crmContacts.companyId, crmContacts.id] }).onDelete('restrict'),
  foreignKey({ name: 'crm_meetings_opportunity_fk', columns: [t.companyId, t.contactId, t.opportunityId], foreignColumns: [crmOpportunities.companyId, crmOpportunities.contactId, crmOpportunities.id] }).onDelete('restrict'),
  foreignKey({ name: 'crm_meetings_assignee_fk', columns: [t.companyId, t.assignedUserId], foreignColumns: [companyUsers.companyId, companyUsers.userId] }).onDelete('restrict'),
  foreignKey({ name: 'crm_meetings_creator_fk', columns: [t.companyId, t.createdByUserId], foreignColumns: [companyUsers.companyId, companyUsers.userId] }).onDelete('restrict'),
  check('crm_meetings_period_chk', sql`${t.endsAt} > ${t.startsAt}`),
  check('crm_meetings_timezone_chk', sql`length(btrim(${t.timezone})) > 0`),
  check('crm_meetings_status_chk', sql`${t.status} IN ('SCHEDULED','COMPLETED','CANCELED','NO_SHOW')`),
  check('crm_meetings_lifecycle_chk', sql`(${t.status} = 'COMPLETED') = (${t.completedAt} IS NOT NULL) AND (${t.status} = 'CANCELED') = (${t.canceledAt} IS NOT NULL)`),
  check('crm_meetings_version_chk', sql`${t.version} >= 1`),
  check('crm_meetings_revision_chk', sql`${t.scheduleRevision} >= 1`),
  check('crm_meetings_command_chk', sql`length(btrim(${t.commandNamespace})) > 0 AND length(btrim(${t.idempotencyKey})) > 0 AND ${t.requestHash} ~ '^[a-f0-9]{64}$'`),
  check('crm_meetings_text_chk', sql`(${t.outcomeNotes} IS NULL OR length(${t.outcomeNotes}) <= 10000) AND (${t.nextSteps} IS NULL OR length(${t.nextSteps}) <= 10000)`),
  index('crm_meetings_calendar_idx').on(t.companyId, t.startsAt, t.id),
  index('crm_meetings_assignee_idx').on(t.companyId, t.assignedUserId, t.startsAt, t.id),
  index('crm_meetings_contact_idx').on(t.companyId, t.contactId, t.startsAt.desc(), t.id.desc()),
  index('crm_meetings_opportunity_idx').on(t.companyId, t.opportunityId, t.startsAt.desc(), t.id.desc()).where(sql`${t.opportunityId} IS NOT NULL`),
]);

export const crmMeetingParticipants = pgTable('crm_meeting_participants', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'restrict' }),
  meetingId: uuid('meeting_id').notNull(),
  kind: varchar('kind', { length: 16 }).notNull(),
  contactId: uuid('contact_id'),
  userId: uuid('user_id'),
  name: varchar('name', { length: 200 }),
  email: varchar('email', { length: 254 }),
  phone: varchar('phone', { length: 64 }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  foreignKey({ name: 'crm_meeting_participants_meeting_fk', columns: [t.companyId, t.meetingId], foreignColumns: [crmMeetings.companyId, crmMeetings.id] }).onDelete('cascade'),
  foreignKey({ name: 'crm_meeting_participants_contact_fk', columns: [t.companyId, t.contactId], foreignColumns: [crmContacts.companyId, crmContacts.id] }).onDelete('restrict'),
  foreignKey({ name: 'crm_meeting_participants_user_fk', columns: [t.companyId, t.userId], foreignColumns: [companyUsers.companyId, companyUsers.userId] }).onDelete('restrict'),
  check('crm_meeting_participants_kind_chk', sql`(${t.kind} = 'CONTACT' AND ${t.contactId} IS NOT NULL AND ${t.userId} IS NULL) OR (${t.kind} = 'USER' AND ${t.userId} IS NOT NULL AND ${t.contactId} IS NULL) OR (${t.kind} = 'EXTERNAL' AND ${t.userId} IS NULL AND ${t.contactId} IS NULL AND (${t.name} IS NOT NULL OR ${t.email} IS NOT NULL OR ${t.phone} IS NOT NULL))`),
  check('crm_meeting_participants_email_chk', sql`${t.email} IS NULL OR ${t.email} = lower(btrim(${t.email}))`),
  uniqueIndex('crm_meeting_participants_contact_uq').on(t.companyId, t.meetingId, t.contactId).where(sql`${t.contactId} IS NOT NULL`),
  uniqueIndex('crm_meeting_participants_user_uq').on(t.companyId, t.meetingId, t.userId).where(sql`${t.userId} IS NOT NULL`),
  index('crm_meeting_participants_meeting_idx').on(t.companyId, t.meetingId, t.createdAt),
]);

export const crmMeetingReminders = pgTable('crm_meeting_reminder_rules', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'restrict' }),
  meetingId: uuid('meeting_id').notNull(),
  minutesBefore: integer('minutes_before').notNull(),
  channel: varchar('channel', { length: 16 }).default('IN_APP').notNull(),
  active: boolean('active').default(true).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  foreignKey({ name: 'crm_meeting_reminders_meeting_fk', columns: [t.companyId, t.meetingId], foreignColumns: [crmMeetings.companyId, crmMeetings.id] }).onDelete('cascade'),
  unique('crm_meeting_reminders_id_uq').on(t.companyId, t.meetingId, t.id),
  uniqueIndex('crm_meeting_reminders_rule_uq').on(t.companyId, t.meetingId, t.channel, t.minutesBefore).where(sql`${t.active}`),
  check('crm_meeting_reminders_minutes_chk', sql`${t.minutesBefore} >= 0 AND ${t.minutesBefore} <= 10080`),
  check('crm_meeting_reminders_channel_chk', sql`${t.channel} IN ('IN_APP')`),
]);

export const crmMeetingReminderOccurrences = pgTable('crm_meeting_reminder_occurrences', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull(),
  meetingId: uuid('meeting_id').notNull(),
  ruleId: uuid('rule_id').notNull(),
  recipientUserId: uuid('recipient_user_id').notNull(),
  scheduleRevision: integer('schedule_revision').notNull(),
  remindAt: timestamp('remind_at', { withTimezone: true }).notNull(),
  status: varchar('status', { length: 16 }).default('PENDING').notNull(),
  deliveredAt: timestamp('delivered_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  unique('crm_reminder_occurrences_company_id_uq').on(t.companyId, t.recipientUserId, t.id),
  unique('crm_reminder_occurrences_delivery_uq').on(t.companyId, t.meetingId, t.ruleId, t.scheduleRevision, t.recipientUserId),
  foreignKey({ name: 'crm_reminder_occurrences_rule_fk', columns: [t.companyId, t.meetingId, t.ruleId], foreignColumns: [crmMeetingReminders.companyId, crmMeetingReminders.meetingId, crmMeetingReminders.id] }).onDelete('restrict'),
  foreignKey({ name: 'crm_reminder_occurrences_user_fk', columns: [t.companyId, t.recipientUserId], foreignColumns: [companyUsers.companyId, companyUsers.userId] }).onDelete('restrict'),
  check('crm_reminder_occurrences_revision_chk', sql`${t.scheduleRevision} >= 1`),
  check('crm_reminder_occurrences_status_chk', sql`${t.status} IN ('PENDING','DELIVERED','CANCELED','EXPIRED')`),
  check('crm_reminder_occurrences_delivery_chk', sql`(${t.status} = 'DELIVERED') = (${t.deliveredAt} IS NOT NULL)`),
  index('crm_reminder_occurrences_due_idx').on(t.status, t.remindAt, t.id),
]);

export const userNotifications = pgTable('user_notifications', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull(),
  recipientUserId: uuid('recipient_user_id').notNull(),
  meetingId: uuid('meeting_id').notNull(),
  occurrenceId: uuid('occurrence_id').notNull(),
  title: varchar('title', { length: 200 }).notNull(),
  body: text('body').notNull(),
  readAt: timestamp('read_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  unique('user_notifications_occurrence_uq').on(t.occurrenceId),
  foreignKey({ name: 'user_notifications_occurrence_fk', columns: [t.companyId, t.recipientUserId, t.occurrenceId], foreignColumns: [crmMeetingReminderOccurrences.companyId, crmMeetingReminderOccurrences.recipientUserId, crmMeetingReminderOccurrences.id] }).onDelete('restrict'),
  foreignKey({ name: 'user_notifications_meeting_fk', columns: [t.companyId, t.meetingId], foreignColumns: [crmMeetings.companyId, crmMeetings.id] }).onDelete('restrict'),
  index('user_notifications_inbox_idx').on(t.companyId, t.recipientUserId, t.createdAt.desc(), t.id.desc()),
]);

export const crmMeetingEvents = pgTable('crm_meeting_events', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'restrict' }),
  meetingId: uuid('meeting_id').notNull(),
  contactId: uuid('contact_id').notNull(),
  opportunityId: uuid('opportunity_id'),
  kind: varchar('kind', { length: 32 }).notNull(),
  actorType: varchar('actor_type', { length: 20 }).notNull(),
  actorUserId: uuid('actor_user_id'),
  changes: jsonb('changes').$type<Record<string, unknown>>().default({}).notNull(),
  note: text('note'),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  foreignKey({ name: 'crm_meeting_events_meeting_fk', columns: [t.companyId, t.contactId, t.meetingId], foreignColumns: [crmMeetings.companyId, crmMeetings.contactId, crmMeetings.id] }).onDelete('restrict'),
  foreignKey({ name: 'crm_meeting_events_contact_fk', columns: [t.companyId, t.contactId], foreignColumns: [crmContacts.companyId, crmContacts.id] }).onDelete('restrict'),
  foreignKey({ name: 'crm_meeting_events_opportunity_fk', columns: [t.companyId, t.contactId, t.opportunityId], foreignColumns: [crmOpportunities.companyId, crmOpportunities.contactId, crmOpportunities.id] }).onDelete('restrict'),
  foreignKey({ name: 'crm_meeting_events_actor_fk', columns: [t.companyId, t.actorUserId], foreignColumns: [companyUsers.companyId, companyUsers.userId] }).onDelete('restrict'),
  check('crm_meeting_events_kind_chk', sql`${t.kind} IN ('CREATED','UPDATED','RESCHEDULED','STATUS_CHANGED','PARTICIPANTS_CHANGED','REMINDERS_CHANGED')`),
  check('crm_meeting_events_actor_chk', sql`${t.actorType} IN ('USER','NERO','SYSTEM') AND (${t.actorType} = 'SYSTEM' OR ${t.actorUserId} IS NOT NULL)`),
  check('crm_meeting_events_changes_chk', sql`jsonb_typeof(${t.changes}) = 'object'`),
  check('crm_meeting_events_note_chk', sql`${t.note} IS NULL OR length(${t.note}) <= 10000`),
  index('crm_meeting_events_meeting_idx').on(t.companyId, t.meetingId, t.occurredAt.desc(), t.id.desc()),
]);

export const crmProposalCounters = pgTable('crm_proposal_counters', {
  companyId: uuid('company_id').primaryKey().references(() => companies.id, { onDelete: 'restrict' }),
  nextNumber: integer('next_number').default(1).notNull(),
}, (t) => [check('crm_proposal_counter_positive_chk', sql`${t.nextNumber} > 0`)]);

export const crmProposals = pgTable('crm_proposals', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'restrict' }),
  proposalNumber: integer('proposal_number').notNull(),
  contactId: uuid('contact_id').notNull(), opportunityId: uuid('opportunity_id').notNull(), customerId: uuid('customer_id').notNull(),
  replacesProposalId: uuid('replaces_proposal_id'),
  recipientName: varchar('recipient_name', { length: 200 }).notNull(),
  recipientOrganization: varchar('recipient_organization', { length: 200 }),
  recipientEmail: varchar('recipient_email', { length: 254 }), recipientTaxId: varchar('recipient_tax_id', { length: 14 }),
  subtotalAmount: numeric('subtotal_amount', { precision: 15, scale: 2 }).notNull(),
  discountAmount: numeric('discount_amount', { precision: 15, scale: 2 }).notNull(),
  totalAmount: numeric('total_amount', { precision: 15, scale: 2 }).notNull(),
  status: varchar('status', { length: 16 }).default('DRAFT').notNull(), version: integer('version').default(1).notNull(),
  issuedSnapshot: jsonb('issued_snapshot').$type<Record<string, unknown>>(), issuedHash: char('issued_hash', { length: 64 }),
  sentAt: timestamp('sent_at', { withTimezone: true }), acceptedAt: timestamp('accepted_at', { withTimezone: true }),
  declinedAt: timestamp('declined_at', { withTimezone: true }), declineReason: varchar('decline_reason', { length: 1000 }),
  convertedAt: timestamp('converted_at', { withTimezone: true }),
  // Exclusão lógica: some das listas e das ações, mas preserva o histórico do CRM que referencia a proposta.
  deletedAt: timestamp('deleted_at', { withTimezone: true }), deletedByUserId: uuid('deleted_by_user_id'),
  createdByUserId: uuid('created_by_user_id').notNull(), ...timestamps,
}, (t) => [
  unique('crm_proposals_company_id_uq').on(t.companyId, t.id),
  unique('crm_proposals_context_id_uq').on(t.companyId, t.contactId, t.opportunityId, t.id),
  unique('crm_proposals_number_uq').on(t.companyId, t.proposalNumber),
  foreignKey({ name: 'crm_proposals_opportunity_fk', columns: [t.companyId, t.contactId, t.opportunityId], foreignColumns: [crmOpportunities.companyId, crmOpportunities.contactId, crmOpportunities.id] }).onDelete('restrict'),
  foreignKey({ name: 'crm_proposals_customer_fk', columns: [t.companyId, t.customerId], foreignColumns: [customers.companyId, customers.id] }).onDelete('restrict'),
  foreignKey({ name: 'crm_proposals_previous_fk', columns: [t.companyId, t.replacesProposalId], foreignColumns: [t.companyId, t.id] }).onDelete('restrict'),
  foreignKey({ name: 'crm_proposals_creator_fk', columns: [t.companyId, t.createdByUserId], foreignColumns: [companyUsers.companyId, companyUsers.userId] }).onDelete('restrict'),
  foreignKey({ name: 'crm_proposals_deleter_fk', columns: [t.companyId, t.deletedByUserId], foreignColumns: [companyUsers.companyId, companyUsers.userId] }).onDelete('restrict'),
  check('crm_proposals_deleted_chk', sql`(${t.deletedAt} IS NULL) = (${t.deletedByUserId} IS NULL) AND (${t.deletedAt} IS NULL OR ${t.status} <> 'CONVERTED')`),
  check('crm_proposals_status_chk', sql`${t.status} IN ('DRAFT','SENT','ACCEPTED','DECLINED','CONVERTED')`),
  check('crm_proposals_identity_chk', sql`${t.proposalNumber} > 0 AND ${t.version} > 0 AND length(btrim(${t.recipientName})) > 0`),
  check('crm_proposals_totals_chk', sql`${t.subtotalAmount} >= 0 AND ${t.discountAmount} >= 0 AND ${t.discountAmount} <= ${t.subtotalAmount} AND ${t.totalAmount} = ${t.subtotalAmount} - ${t.discountAmount}`),
  check('crm_proposals_issue_chk', sql`(${t.status} = 'DRAFT' AND ${t.issuedSnapshot} IS NULL AND ${t.issuedHash} IS NULL AND ${t.sentAt} IS NULL) OR (${t.status} <> 'DRAFT' AND ${t.issuedSnapshot} IS NOT NULL AND ${t.issuedHash} IS NOT NULL AND jsonb_typeof(${t.issuedSnapshot}) = 'object' AND ${t.issuedHash} ~ '^[a-f0-9]{64}$' AND ${t.sentAt} IS NOT NULL)`),
  check('crm_proposals_dates_chk', sql`(${t.acceptedAt} IS NOT NULL) = (${t.status} IN ('ACCEPTED','CONVERTED')) AND (${t.declinedAt} IS NOT NULL) = (${t.status} = 'DECLINED') AND (${t.convertedAt} IS NOT NULL) = (${t.status} = 'CONVERTED')`),
  index('crm_proposals_recent_idx').on(t.companyId, t.createdAt.desc(), t.id.desc()),
  index('crm_proposals_opportunity_idx').on(t.companyId, t.opportunityId, t.createdAt.desc()),
  index('crm_proposals_customer_idx').on(t.companyId, t.customerId, t.createdAt.desc()),
]);

export const crmProposalItems = pgTable('crm_proposal_items', {
  id: uuid('id').defaultRandom().primaryKey(), companyId: uuid('company_id').notNull(), proposalId: uuid('proposal_id').notNull(),
  serviceId: uuid('service_id').notNull(), position: integer('position').notNull(),
  serviceNameSnapshot: varchar('service_name_snapshot', { length: 200 }).notNull(), descriptionSnapshot: text('description_snapshot'),
  unitLabelSnapshot: varchar('unit_label_snapshot', { length: 16 }).notNull(),
  nationalTaxCodeSnapshot: varchar('national_tax_code_snapshot', { length: 6 }), nbsCodeSnapshot: varchar('nbs_code_snapshot', { length: 9 }),
  quantity: numeric('quantity', { precision: 15, scale: 4 }).notNull(), unitPrice: numeric('unit_price', { precision: 15, scale: 2 }).notNull(),
  grossAmount: numeric('gross_amount', { precision: 15, scale: 2 }).notNull(),
  discountType: varchar('discount_type', { length: 16 }).default('AMOUNT').notNull(),
  discountInput: numeric('discount_input', { precision: 15, scale: 2 }).default('0.00').notNull(),
  discountAmount: numeric('discount_amount', { precision: 15, scale: 2 }).notNull(), totalAmount: numeric('total_amount', { precision: 15, scale: 2 }).notNull(),
}, (t) => [
  unique('crm_proposal_items_position_uq').on(t.companyId, t.proposalId, t.position),
  foreignKey({ name: 'crm_proposal_items_proposal_fk', columns: [t.companyId, t.proposalId], foreignColumns: [crmProposals.companyId, crmProposals.id] }).onDelete('restrict'),
  foreignKey({ name: 'crm_proposal_items_service_fk', columns: [t.companyId, t.serviceId], foreignColumns: [services.companyId, services.id] }).onDelete('restrict'),
  check('crm_proposal_items_totals_chk', sql`${t.position} > 0 AND ${t.quantity} > 0 AND ${t.unitPrice} >= 0 AND ${t.grossAmount} = round(${t.quantity} * ${t.unitPrice}, 2) AND ${t.discountAmount} >= 0 AND ${t.discountAmount} <= ${t.grossAmount} AND ${t.totalAmount} = ${t.grossAmount} - ${t.discountAmount}`),
  check('crm_proposal_items_discount_chk', sql`${t.discountInput} >= 0 AND ((${t.discountType} = 'AMOUNT' AND ${t.discountAmount} = ${t.discountInput}) OR (${t.discountType} = 'PERCENT' AND ${t.discountInput} <= 100 AND ${t.discountAmount} = round(${t.grossAmount} * ${t.discountInput} / 100, 2)))`),
]);

export const crmProposalEvents = pgTable('crm_proposal_events', {
  id: uuid('id').defaultRandom().primaryKey(), companyId: uuid('company_id').notNull(), proposalId: uuid('proposal_id').notNull(),
  actorType: varchar('actor_type', { length: 20 }).notNull(), actorUserId: uuid('actor_user_id'), eventType: varchar('event_type', { length: 32 }).notNull(),
  before: jsonb('before').$type<Record<string, unknown>>(), after: jsonb('after').$type<Record<string, unknown>>(), reason: text('reason'),
  recordedAt: timestamp('recorded_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  foreignKey({ name: 'crm_proposal_events_proposal_fk', columns: [t.companyId, t.proposalId], foreignColumns: [crmProposals.companyId, crmProposals.id] }).onDelete('restrict'),
  foreignKey({ name: 'crm_proposal_events_actor_fk', columns: [t.companyId, t.actorUserId], foreignColumns: [companyUsers.companyId, companyUsers.userId] }).onDelete('restrict'),
  check('crm_proposal_events_actor_chk', sql`${t.actorType} IN ('USER','NERO','SYSTEM') AND (${t.actorType} = 'SYSTEM' OR ${t.actorUserId} IS NOT NULL)`),
  index('crm_proposal_events_history_idx').on(t.companyId, t.proposalId, t.recordedAt.desc(), t.id.desc()),
]);

export const crmProposalCommands = pgTable('crm_proposal_commands', {
  companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'restrict' }), namespace: varchar('namespace', { length: 160 }).notNull(),
  idempotencyKey: varchar('idempotency_key', { length: 128 }).notNull(), requestHash: char('request_hash', { length: 64 }).notNull(),
  proposalId: uuid('proposal_id').notNull(), result: jsonb('result').$type<Record<string, unknown>>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  primaryKey({ columns: [t.companyId, t.namespace, t.idempotencyKey] }),
  foreignKey({ name: 'crm_proposal_commands_proposal_fk', columns: [t.companyId, t.proposalId], foreignColumns: [crmProposals.companyId, crmProposals.id] }).onDelete('restrict'),
]);

export const crmActivities = pgTable('crm_activities', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'restrict' }),
  contactId: uuid('contact_id').notNull(),
  opportunityId: uuid('opportunity_id'),
  meetingId: uuid('meeting_id'),
  proposalId: uuid('proposal_id'),
  entryId: uuid('entry_id'),
  kind: varchar('kind', { length: 40 }).notNull(),
  actorType: varchar('actor_type', { length: 20 }).notNull(),
  actorUserId: uuid('actor_user_id'),
  note: text('note'),
  changes: jsonb('changes').$type<Record<string, unknown>>().default({}).notNull(),
  causeReference: varchar('cause_reference', { length: 160 }),
  commandNamespace: varchar('command_namespace', { length: 160 }),
  idempotencyKey: varchar('idempotency_key', { length: 128 }),
  requestHash: char('request_hash', { length: 64 }),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).defaultNow().notNull(),
  recordedAt: timestamp('recorded_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  unique('crm_activities_company_id_uq').on(t.companyId, t.id),
  foreignKey({ name: 'crm_activities_contact_fk', columns: [t.companyId, t.contactId], foreignColumns: [crmContacts.companyId, crmContacts.id] }).onDelete('restrict'),
  foreignKey({ name: 'crm_activities_opportunity_fk', columns: [t.companyId, t.contactId, t.opportunityId], foreignColumns: [crmOpportunities.companyId, crmOpportunities.contactId, crmOpportunities.id] }).onDelete('restrict'),
  foreignKey({ name: 'crm_activities_meeting_fk', columns: [t.companyId, t.contactId, t.meetingId], foreignColumns: [crmMeetings.companyId, crmMeetings.contactId, crmMeetings.id] }).onDelete('restrict'),
  foreignKey({ name: 'crm_activities_proposal_fk', columns: [t.companyId, t.contactId, t.opportunityId, t.proposalId], foreignColumns: [crmProposals.companyId, crmProposals.contactId, crmProposals.opportunityId, crmProposals.id] }).onDelete('restrict'),
  foreignKey({ name: 'crm_activities_entry_fk', columns: [t.companyId, t.contactId, t.entryId], foreignColumns: [crmLeadEntries.companyId, crmLeadEntries.contactId, crmLeadEntries.id] }).onDelete('restrict'),
  foreignKey({ name: 'crm_activities_actor_fk', columns: [t.companyId, t.actorUserId], foreignColumns: [companyUsers.companyId, companyUsers.userId] }).onDelete('restrict'),
  check('crm_activities_kind_chk', sql`${t.kind} IN ('CONTACT_CREATED','ENTRY_RECEIVED','OPPORTUNITY_CREATED','CONTACT_UPDATED','ASSIGNED','STAGE_CHANGED','STATUS_CHANGED','NOTE_ADDED','CUSTOMER_LINKED','ARCHIVED','RESTORED','MEETING_CREATED','MEETING_UPDATED','MEETING_RESCHEDULED','MEETING_STATUS_CHANGED','PROPOSAL_CREATED','PROPOSAL_UPDATED','PROPOSAL_SENT','PROPOSAL_ACCEPTED','PROPOSAL_DECLINED','PROPOSAL_CONVERTED','PROPOSAL_DELETED','PROPOSAL_SALE_DRAFT_CREATED','PROPOSAL_SALE_DRAFT_DISCARDED','PROPOSAL_SALE_CONFIRMED','PROPOSAL_CONVERSION_REVERTED')`),
  check('crm_activities_actor_chk', sql`${t.actorType} IN ('USER','NERO','SYSTEM','INTEGRATION') AND (${t.actorType} NOT IN ('USER','NERO') OR ${t.actorUserId} IS NOT NULL)`),
  check('crm_activities_note_chk', sql`${t.note} IS NULL OR length(${t.note}) <= 10000`),
  check('crm_activities_changes_chk', sql`jsonb_typeof(${t.changes}) = 'object'`),
  check('crm_activities_command_chk', sql`(${t.commandNamespace} IS NULL AND ${t.idempotencyKey} IS NULL AND ${t.requestHash} IS NULL) OR (${t.commandNamespace} IS NOT NULL AND length(btrim(${t.commandNamespace})) > 0 AND ${t.idempotencyKey} IS NOT NULL AND length(btrim(${t.idempotencyKey})) > 0 AND ${t.requestHash} IS NOT NULL AND ${t.requestHash} ~ '^[a-f0-9]{64}$')`),
  uniqueIndex('crm_activities_command_uq').on(t.companyId, t.commandNamespace, t.idempotencyKey).where(sql`${t.idempotencyKey} IS NOT NULL`),
  index('crm_activities_contact_idx').on(t.companyId, t.contactId, t.recordedAt.desc(), t.id.desc()),
  index('crm_activities_opportunity_idx').on(t.companyId, t.opportunityId, t.recordedAt.desc(), t.id.desc()).where(sql`${t.opportunityId} IS NOT NULL`),
  index('crm_activities_opportunity_status_date_idx').on(t.companyId, t.opportunityId, t.occurredAt.desc(), t.recordedAt.desc(), t.id.desc()).where(sql`${t.kind} = 'STATUS_CHANGED' AND ${t.opportunityId} IS NOT NULL`),
  index('crm_activities_meeting_idx').on(t.companyId, t.meetingId, t.recordedAt.desc(), t.id.desc()).where(sql`${t.meetingId} IS NOT NULL`),
]);

export const supportConversations = pgTable(
  'support_conversations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'restrict' }),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
    status: varchar('status', { length: 16 }).default('ACTIVE').notNull(),
    lastMessageAt: timestamp('last_message_at', { withTimezone: true }).defaultNow().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    closedAt: timestamp('closed_at', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('support_conversations_active_uq').on(table.companyId, table.userId).where(sql`${table.status} = 'ACTIVE'`),
    foreignKey({
      name: 'support_conversations_company_user_fk',
      columns: [table.companyId, table.userId],
      foreignColumns: [companyUsers.companyId, companyUsers.userId],
    }).onDelete('restrict'),
    check('support_conversations_status_chk', sql`${table.status} IN ('ACTIVE', 'CLOSED')`),
  ],
);

export const supportMessages = pgTable(
  'support_messages',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    seq: bigint('seq', { mode: 'number' }).generatedAlwaysAsIdentity().notNull(),
    conversationId: uuid('conversation_id').notNull().references(() => supportConversations.id, { onDelete: 'restrict' }),
    companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'restrict' }),
    role: varchar('role', { length: 16 }).notNull(),
    blocks: jsonb('blocks').$type<Record<string, unknown>[]>().notNull(),
    llmItems: jsonb('llm_items').$type<unknown[]>().default(sql`'[]'::jsonb`).notNull(),
    model: varchar('model', { length: 80 }),
    inputTokens: integer('input_tokens'),
    outputTokens: integer('output_tokens'),
    toolCallCount: integer('tool_call_count').default(0).notNull(),
    errorCode: varchar('error_code', { length: 40 }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('support_messages_conversation_idx').on(table.conversationId, table.seq),
    index('support_messages_company_role_idx').on(table.companyId, table.role, table.createdAt),
    check('support_messages_role_chk', sql`${table.role} IN ('user', 'assistant')`),
    check('support_messages_counts_chk', sql`(${table.inputTokens} IS NULL OR ${table.inputTokens} >= 0) AND (${table.outputTokens} IS NULL OR ${table.outputTokens} >= 0) AND ${table.toolCallCount} >= 0`),
  ],
);

export const supportActions = pgTable(
  'support_actions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    conversationId: uuid('conversation_id').notNull().references(() => supportConversations.id, { onDelete: 'restrict' }),
    messageId: uuid('message_id').notNull().references(() => supportMessages.id, { onDelete: 'restrict' }),
    companyId: uuid('company_id').notNull().references(() => companies.id, { onDelete: 'restrict' }),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
    kind: varchar('kind', { length: 32 }).notNull(),
    status: varchar('status', { length: 16 }).default('PENDING').notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    resultEntityId: uuid('result_entity_id'),
    errorMessage: text('error_message'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex('support_actions_pending_uq').on(table.conversationId).where(sql`${table.status} = 'PENDING'`),
    index('support_actions_company_user_idx').on(table.companyId, table.userId, table.createdAt),
    foreignKey({
      name: 'support_actions_company_user_fk',
      columns: [table.companyId, table.userId],
      foreignColumns: [companyUsers.companyId, companyUsers.userId],
    }).onDelete('restrict'),
    check('support_actions_kind_chk', sql`${table.kind} IN ('CREATE_CUSTOMER', 'CREATE_SERVICE')`),
    check('support_actions_status_chk', sql`${table.status} IN ('PENDING', 'CONFIRMED', 'CANCELED', 'EXPIRED', 'FAILED')`),
  ],
);

// Planos e Cobrança (Spec Planos e Cobrança seção 7). Sem RLS nesta entrega (11.6): acesso só pelo módulo billing.
// 24900 = PLAN_PRICE_CENTS (backend/src/billing); o SQL não importa o código.
export const companyPlans = pgTable('company_plans', {
  id: uuid('id').defaultRandom().primaryKey(),
  accountId: uuid('account_id').notNull().references(() => accounts.id, { onDelete: 'restrict' }),
  companyId: uuid('company_id'),
  taxId: varchar('tax_id', { length: 14 }),
  taxIdException: boolean('tax_id_exception').default(false).notNull(),
  requestedTradeName: varchar('requested_trade_name', { length: 200 }),
  state: varchar('state', { length: 16 }).notNull(),
  debitMode: varchar('debit_mode', { length: 16 }).notNull().default('MANUAL'),
  anchorDay: smallint('anchor_day'),
  paidThroughDate: date('paid_through_date'),
  currentDueDate: date('current_due_date'),
  accessUntil: timestamp('access_until', { withTimezone: true }),
  endsAt: timestamp('ends_at', { withTimezone: true }),
  cancelRequestedAt: timestamp('cancel_requested_at', { withTimezone: true }),
  cancelRequestedBy: uuid('cancel_requested_by').references((): AnyPgColumn => users.id, { onDelete: 'restrict' }),
  canceledAt: timestamp('canceled_at', { withTimezone: true }),
  expiredAt: timestamp('expired_at', { withTimezone: true }),
  exemptReason: text('exempt_reason'),
  asaasCustomerId: varchar('asaas_customer_id', { length: 40 }),
  activeAuthorizationId: uuid('active_authorization_id').references((): AnyPgColumn => billingPixAuthorizations.id, { onDelete: 'restrict' }),
  createdByUserId: uuid('created_by_user_id').notNull().references((): AnyPgColumn => users.id, { onDelete: 'restrict' }),
  version: integer('version').default(1).notNull(),
  ...timestamps,
}, t => [
  foreignKey({ name: 'company_plans_company_fk', columns: [t.accountId, t.companyId], foreignColumns: [companies.accountId, companies.id] }).onDelete('restrict'),
  unique('company_plans_asaas_customer_uq').on(t.asaasCustomerId),
  uniqueIndex('company_plans_company_current_uq').on(t.companyId).where(sql`${t.state} IN ('PENDING','ACTIVE','EXEMPT')`),
  uniqueIndex('company_plans_tax_id_current_uq').on(t.taxId).where(sql`${t.state} IN ('PENDING','ACTIVE','EXEMPT') AND NOT ${t.taxIdException}`),
  index('company_plans_company_idx').on(t.companyId),
  index('company_plans_account_idx').on(t.accountId),
  index('company_plans_due_idx').on(t.state, t.currentDueDate),
  index('company_plans_ends_idx').on(t.state, t.endsAt),
  index('company_plans_created_idx').on(t.state, t.createdAt),
  check('company_plans_state_chk', sql`${t.state} IN ('PENDING','ACTIVE','EXEMPT','CANCELED','EXPIRED')`),
  check('company_plans_debit_mode_chk', sql`${t.debitMode} IN ('AUTOMATIC','MANUAL')`),
  check('company_plans_anchor_day_chk', sql`${t.anchorDay} IS NULL OR ${t.anchorDay} BETWEEN 1 AND 31`),
  // CNPJ ou CPF: o checkout só aceita CNPJ (validação na aplicação), mas o banco aceita CPF para exceções do Pedro via SQL.
  check('company_plans_tax_id_chk', sql`${t.taxId} IS NULL OR ${t.taxId} ~ '^[A-Z0-9]{12}[0-9]{2}$' OR ${t.taxId} ~ '^[0-9]{11}$'`),
  check('company_plans_tax_id_required_chk', sql`${t.taxId} IS NOT NULL OR ${t.state} = 'EXEMPT'`),
  // coalesce: sem ele, nome NULL tornaria o CHECK nulo, e CHECK nulo passa.
  check('company_plans_pending_name_chk', sql`${t.state} <> 'PENDING' OR ${t.companyId} IS NOT NULL OR coalesce(length(btrim(${t.requestedTradeName})), 0) > 0`),
  check('company_plans_active_chk', sql`${t.state} <> 'ACTIVE' OR (${t.anchorDay} IS NOT NULL AND ${t.paidThroughDate} IS NOT NULL AND ${t.currentDueDate} IS NOT NULL AND ${t.accessUntil} IS NOT NULL AND ${t.debitMode} IS NOT NULL)`),
  check('company_plans_canceled_chk', sql`${t.state} <> 'CANCELED' OR ${t.canceledAt} IS NOT NULL`),
  check('company_plans_due_chk', sql`${t.currentDueDate} >= ${t.paidThroughDate}`),
]);

/** Idempotência do checkout (Spec 7): a chave vale por titular e é gravada também quando o plano é reaproveitado. */
export const billingCheckoutRequests = pgTable('billing_checkout_requests', {
  userId: uuid('user_id').notNull().references((): AnyPgColumn => users.id, { onDelete: 'restrict' }),
  requestKey: varchar('request_key', { length: 200 }).notNull(),
  requestHash: char('request_hash', { length: 64 }).notNull(),
  planId: uuid('plan_id').notNull().references((): AnyPgColumn => companyPlans.id, { onDelete: 'restrict' }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, t => [
  primaryKey({ name: 'billing_checkout_requests_pk', columns: [t.userId, t.requestKey] }),
  index('billing_checkout_requests_plan_idx').on(t.planId),
]);

export const billingCharges = pgTable('billing_charges', {
  id: uuid('id').defaultRandom().primaryKey(),
  planId: uuid('plan_id').notNull().references((): AnyPgColumn => companyPlans.id, { onDelete: 'restrict' }),
  periodDueDate: date('period_due_date').notNull(),
  kind: varchar('kind', { length: 16 }).notNull(),
  status: varchar('status', { length: 24 }).notNull(),
  amountCents: integer('amount_cents').notNull(),
  asaasPaymentId: varchar('asaas_payment_id', { length: 40 }),
  asaasAuthorizationId: varchar('asaas_authorization_id', { length: 64 }),
  asaasInstructionId: varchar('asaas_instruction_id', { length: 64 }),
  retryCount: smallint('retry_count').default(0).notNull(),
  nextRetryDate: date('next_retry_date'),
  qrPayload: text('qr_payload'),
  qrExpiresAt: timestamp('qr_expires_at', { withTimezone: true }),
  paidAt: timestamp('paid_at', { withTimezone: true }),
  paymentDate: date('payment_date'),
  duplicateOfChargeId: uuid('duplicate_of_charge_id').references((): AnyPgColumn => billingCharges.id, { onDelete: 'restrict' }),
  requestKey: varchar('request_key', { length: 200 }),
  requestHash: char('request_hash', { length: 64 }),
  requestedByUserId: uuid('requested_by_user_id').references((): AnyPgColumn => users.id, { onDelete: 'restrict' }),
  lastError: text('last_error'),
  version: integer('version').default(1).notNull(),
  ...timestamps,
}, t => [
  unique('billing_charges_asaas_payment_uq').on(t.asaasPaymentId),
  uniqueIndex('billing_charges_open_period_uq').on(t.planId, t.periodDueDate).where(sql`${t.status} IN ('CREATING','UNKNOWN','AWAITING_PAYMENT')`),
  uniqueIndex('billing_charges_paid_period_uq').on(t.planId, t.periodDueDate).where(sql`${t.status} = 'PAID'`),
  uniqueIndex('billing_charges_request_uq').on(t.planId, t.requestKey).where(sql`${t.requestKey} IS NOT NULL`),
  index('billing_charges_status_updated_idx').on(t.status, t.updatedAt),
  index('billing_charges_status_retry_idx').on(t.status, t.nextRetryDate),
  check('billing_charges_kind_chk', sql`${t.kind} IN ('FIRST','MANUAL','AUTOMATIC','FALLBACK')`),
  check('billing_charges_status_chk', sql`${t.status} IN ('CREATING','UNKNOWN','AWAITING_PAYMENT','EXPIRED','FORGIVING','FORGIVEN','PAID','CANCELED','FAILED','DUPLICATE_REFUNDING','REFUNDED','REFUND_FAILED')`),
  check('billing_charges_amount_chk', sql`${t.amountCents} = 24900`),
  check('billing_charges_retry_chk', sql`${t.retryCount} BETWEEN 0 AND 3`),
  check('billing_charges_request_chk', sql`(${t.requestKey} IS NULL) = (${t.requestHash} IS NULL)`),
  check('billing_charges_paid_chk', sql`${t.status} <> 'PAID' OR (${t.paidAt} IS NOT NULL AND ${t.asaasPaymentId} IS NOT NULL)`),
]);

export const billingPixAuthorizations = pgTable('billing_pix_authorizations', {
  id: uuid('id').defaultRandom().primaryKey(),
  planId: uuid('plan_id').notNull().references((): AnyPgColumn => companyPlans.id, { onDelete: 'restrict' }),
  chargeId: uuid('charge_id').notNull().references((): AnyPgColumn => billingCharges.id, { onDelete: 'restrict' }),
  asaasAuthorizationId: varchar('asaas_authorization_id', { length: 64 }),
  contractId: varchar('contract_id', { length: 35 }).notNull(),
  status: varchar('status', { length: 16 }).notNull(),
  startDate: date('start_date').notNull(),
  cancellationReason: varchar('cancellation_reason', { length: 80 }),
  activatedAt: timestamp('activated_at', { withTimezone: true }),
  endedAt: timestamp('ended_at', { withTimezone: true }),
  ...timestamps,
}, t => [
  unique('billing_pix_authorizations_asaas_uq').on(t.asaasAuthorizationId),
  unique('billing_pix_authorizations_contract_uq').on(t.contractId),
  uniqueIndex('billing_pix_authorizations_plan_active_uq').on(t.planId).where(sql`${t.status} = 'ACTIVE'`),
  index('billing_pix_authorizations_plan_idx').on(t.planId),
  check('billing_pix_authorizations_status_chk', sql`${t.status} IN ('CREATING','UNKNOWN','CREATED','ACTIVE','REFUSED','CANCELLED','EXPIRED')`),
]);

export const billingWebhookEvents = pgTable('billing_webhook_events', {
  id: uuid('id').defaultRandom().primaryKey(),
  providerEventId: varchar('provider_event_id', { length: 80 }).notNull(),
  eventType: varchar('event_type', { length: 80 }).notNull(),
  resourceType: varchar('resource_type', { length: 16 }).notNull(),
  resourceId: varchar('resource_id', { length: 64 }),
  payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
  state: varchar('state', { length: 16 }).default('PENDING').notNull(),
  attempts: integer('attempts').default(0).notNull(),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).defaultNow().notNull(),
  processedAt: timestamp('processed_at', { withTimezone: true }),
  lastError: text('last_error'),
  receivedAt: timestamp('received_at', { withTimezone: true }).defaultNow().notNull(),
}, t => [
  unique('billing_webhook_events_provider_event_uq').on(t.providerEventId),
  index('billing_webhook_events_dispatch_idx').on(t.state, t.nextAttemptAt),
  index('billing_webhook_events_retention_idx').on(t.state, t.processedAt),
  check('billing_webhook_events_state_chk', sql`${t.state} IN ('PENDING','PROCESSED','IGNORED','FAILED')`),
  check('billing_webhook_events_resource_chk', sql`${t.resourceType} IN ('PAYMENT','AUTHORIZATION','INSTRUCTION','OTHER')`),
  check('billing_webhook_events_attempts_chk', sql`${t.attempts} >= 0`),
]);

export const billingEffects = pgTable('billing_effects', {
  id: uuid('id').defaultRandom().primaryKey(),
  planId: uuid('plan_id').notNull().references((): AnyPgColumn => companyPlans.id, { onDelete: 'restrict' }),
  chargeId: uuid('charge_id').references((): AnyPgColumn => billingCharges.id, { onDelete: 'restrict' }),
  authorizationId: uuid('authorization_id').references((): AnyPgColumn => billingPixAuthorizations.id, { onDelete: 'restrict' }),
  type: varchar('type', { length: 32 }).notNull(),
  payload: jsonb('payload').$type<Record<string, unknown>>().default(sql`'{}'::jsonb`).notNull(),
  state: varchar('state', { length: 16 }).default('PENDING').notNull(),
  attempts: integer('attempts').default(0).notNull(),
  availableAt: timestamp('available_at', { withTimezone: true }).defaultNow().notNull(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  lastError: text('last_error'),
  ...timestamps,
}, t => [
  uniqueIndex('billing_effects_pending_uq').on(t.type, t.chargeId).where(sql`${t.state} = 'PENDING'`),
  // CANCEL_AUTHORIZATION não tem cobrança: sem este índice, charge_id NULL nunca colide e o cancelamento duplica.
  uniqueIndex('billing_effects_pending_authorization_uq').on(t.type, t.authorizationId).where(sql`${t.state} = 'PENDING'`),
  check('billing_effects_target_chk', sql`(${t.type} = 'CANCEL_AUTHORIZATION' AND ${t.authorizationId} IS NOT NULL AND ${t.chargeId} IS NULL)
    OR (${t.type} <> 'CANCEL_AUTHORIZATION' AND ${t.chargeId} IS NOT NULL AND ${t.authorizationId} IS NULL)`),
  index('billing_effects_dispatch_idx').on(t.state, t.availableAt),
  check('billing_effects_type_chk', sql`${t.type} IN ('DELETE_PAYMENT','CANCEL_AUTHORIZATION','REFUND_PAYMENT','REQUEST_RETRY','CREATE_INSTRUCTION')`),
  check('billing_effects_state_chk', sql`${t.state} IN ('PENDING','DONE','FAILED')`),
  check('billing_effects_attempts_chk', sql`${t.attempts} >= 0`),
]);

/** Histórico imutável do plano: o trigger da 0083 recusa UPDATE e DELETE. */
export const billingPlanEvents = pgTable('billing_plan_events', {
  id: uuid('id').defaultRandom().primaryKey(),
  planId: uuid('plan_id').notNull().references((): AnyPgColumn => companyPlans.id, { onDelete: 'restrict' }),
  chargeId: uuid('charge_id').references((): AnyPgColumn => billingCharges.id, { onDelete: 'restrict' }),
  eventType: varchar('event_type', { length: 60 }).notNull(),
  actor: varchar('actor', { length: 16 }).notNull(),
  actorUserId: uuid('actor_user_id').references((): AnyPgColumn => users.id, { onDelete: 'restrict' }),
  data: jsonb('data').$type<Record<string, unknown>>().default(sql`'{}'::jsonb`).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, t => [
  index('billing_plan_events_plan_idx').on(t.planId, t.createdAt),
  check('billing_plan_events_actor_chk', sql`${t.actor} IN ('USER','SYSTEM','WEBHOOK','SQL')`),
  check('billing_plan_events_actor_user_chk', sql`${t.actor} <> 'USER' OR ${t.actorUserId} IS NOT NULL`),
]);
