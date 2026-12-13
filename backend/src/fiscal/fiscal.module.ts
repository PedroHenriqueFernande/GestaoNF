import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { FiscalController } from './fiscal.controller.js';
import { FiscalService } from './fiscal.service.js';
import { CertificateController } from './certificate.controller.js';
import { CertificateService } from './certificate.service.js';
import { FilesModule } from '../files/files.module.js';
import { NfseController } from './nfse.controller.js';
import { NfsePreviewService } from './nfse-preview.service.js';
import { NfseIssuanceService } from './nfse-issuance.service.js';
import { NationalNfseClient } from './nfse-national.client.js';
import { NfseProcessorService } from './nfse-processor.service.js';
import { NfseEventProcessorService } from './nfse-event-processor.service.js';
import { NfseDocumentActionsService } from './nfse-document-actions.service.js';
import { NfseReadinessService } from './nfse-readiness.service.js';
import { NfseRejectionsController } from './nfse-rejections.controller.js';
import { NfseRejectionsService } from './nfse-rejections.service.js';
import { EmailsModule } from '../emails/emails.module.js';
import { ThrottleModule } from '../common/throttle.module.js';
import { NfseXmlExportController } from './nfse-xml-export.controller.js';
import { NfseXmlExportService } from './nfse-xml-export.service.js';
import { AccountantXmlCandidates } from './accountant-xml-candidates.js';
import { AccountantXmlDeliveryService } from './accountant-xml-delivery.service.js';

@Module({ imports: [AuthModule, FilesModule, EmailsModule, ThrottleModule], controllers: [FiscalController, CertificateController, NfseController, NfseRejectionsController, NfseXmlExportController], providers: [FiscalService, CertificateService, NfsePreviewService, NfseIssuanceService, NationalNfseClient, NfseProcessorService, NfseEventProcessorService, NfseDocumentActionsService, NfseReadinessService, NfseRejectionsService, NfseXmlExportService, AccountantXmlCandidates, AccountantXmlDeliveryService], exports: [FiscalService, CertificateService, NfseReadinessService, NfseProcessorService, NfseEventProcessorService, NfseXmlExportService, AccountantXmlCandidates, AccountantXmlDeliveryService, NfsePreviewService, NfseIssuanceService, NfseDocumentActionsService] })
export class FiscalModule {}
