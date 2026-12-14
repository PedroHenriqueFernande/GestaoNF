import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { ThrottleModule } from '../common/throttle.module.js';
import { CompaniesModule } from '../companies/companies.module.js';
import { CrmController } from './crm.controller.js';
import { CrmOverviewController } from './crm-overview.controller.js';
import { CrmPolicyService } from './crm-policy.service.js';
import { CrmHistoryService } from './crm-history.service.js';
import { LeadCaptureService } from './lead-capture.service.js';
import { LeadsService } from './leads.service.js';
import { OpportunitiesService } from './opportunities.service.js';
import { MeetingsController } from './meetings.controller.js';
import { MeetingsService } from './meetings.service.js';
import { MeetingReminderCandidates } from './meeting-reminder-candidates.js';
import { MeetingReminderService } from './meeting-reminder.service.js';
import { SalesModule } from '../sales/sales.module.js';
import { CustomersModule } from '../customers/customers.module.js';
import { ProposalsController } from './proposals.controller.js';
import { ProposalsService } from './proposals.service.js';
import { ProposalReadService } from './proposal-read.service.js';
import { ProposalDocumentService } from './proposal-document.service.js';
import { FormsService } from './forms.service.js';
import { FormsController } from './forms.controller.js';
import { FormSubmissionService } from './form-submission.service.js';
import { PublicFormsController } from './public-forms.controller.js';

@Module({
  imports: [AuthModule, SalesModule, CustomersModule, CompaniesModule, ThrottleModule], controllers: [CrmController, CrmOverviewController, MeetingsController, ProposalsController, FormsController, PublicFormsController],
  providers: [CrmPolicyService, CrmHistoryService, LeadCaptureService, LeadsService, OpportunitiesService, MeetingsService, MeetingReminderService, MeetingReminderCandidates, ProposalsService, ProposalReadService, ProposalDocumentService, FormsService, FormSubmissionService],
  exports: [CrmPolicyService, LeadCaptureService, LeadsService, OpportunitiesService, MeetingsService, MeetingReminderService, ProposalsService, ProposalReadService, ProposalDocumentService, FormsService],
})
export class CrmModule {}
