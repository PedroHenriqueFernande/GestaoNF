import { Module } from '@nestjs/common';
import { AssistantModule } from '../assistant/assistant.module.js';
import { DatabaseModule } from '../database/database.module.js';
import { WhatsAppModule } from '../whatsapp/whatsapp.module.js';
import { OutboxDispatcherService } from './outbox-dispatcher.service.js';
import { WhatsAppWorkersService } from './whatsapp-workers.service.js';
import { CrmModule } from '../crm/crm.module.js';
import { MeetingReminderWorkerService } from './meeting-reminder-worker.service.js';
import { FilesModule } from '../files/files.module.js';
import { FileCleanupWorkerService } from './file-cleanup-worker.service.js';
import { EmailsModule } from '../emails/emails.module.js';
import { EmailWorkerService } from './email-worker.service.js';
import { UsersModule } from '../users/users.module.js';
import { InvitationExpiryWorkerService } from './invitation-expiry-worker.service.js';
import { FiscalModule } from '../fiscal/fiscal.module.js';
import { NfseWorkerService } from './nfse-worker.service.js';
import { NfseOutbox } from './nfse-outbox.js';
import { NfseAlertCandidates } from '../fiscal/nfse-alert-candidates.js';
import { ProfileModule } from '../profile/profile.module.js';
import { ProfileAvatarCleanupWorkerService } from './profile-avatar-cleanup-worker.service.js';
import { NeroRetentionWorkerService } from './nero-retention-worker.service.js';
import { CompaniesModule } from '../companies/companies.module.js';
import { CompanyLogoCleanupWorkerService } from './company-logo-cleanup-worker.service.js';
import { PublicLimitsCleanupWorkerService } from './public-limits-cleanup-worker.service.js';
import { AccountTokensCleanupWorkerService } from './account-tokens-cleanup-worker.service.js';
import { WahaPdfStagingWorkerService } from './waha-pdf-staging-worker.service.js';
import { AccountantXmlWorkerService } from './accountant-xml-worker.service.js';
import { SalesModule } from '../sales/sales.module.js';
import { NeroNfseFollowupWorkerService } from './nero-nfse-followup-worker.service.js';
import { BillingModule } from '../billing/billing.module.js';
import { BillingWebhookWorkerService } from './billing-webhook-worker.service.js';
import { BillingEffectsWorkerService } from './billing-effects-worker.service.js';
import { BillingSchedulerWorkerService } from './billing-scheduler-worker.service.js';
import { BillingReconcilerWorkerService } from './billing-reconciler-worker.service.js';

@Module({
  imports: [DatabaseModule, WhatsAppModule, AssistantModule, CrmModule, FilesModule, EmailsModule, UsersModule, FiscalModule, ProfileModule, CompaniesModule, SalesModule, BillingModule],
  providers: [OutboxDispatcherService, WhatsAppWorkersService, MeetingReminderWorkerService, ProfileAvatarCleanupWorkerService, CompanyLogoCleanupWorkerService, EmailWorkerService, InvitationExpiryWorkerService, NfseWorkerService, NfseOutbox, NfseAlertCandidates, NeroRetentionWorkerService, PublicLimitsCleanupWorkerService, AccountTokensCleanupWorkerService, WahaPdfStagingWorkerService, AccountantXmlWorkerService, NeroNfseFollowupWorkerService, BillingWebhookWorkerService, BillingEffectsWorkerService, BillingSchedulerWorkerService, BillingReconcilerWorkerService],
})
export class WorkerModule {}

