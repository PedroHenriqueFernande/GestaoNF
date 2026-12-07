import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { WahaPdfStagingService } from '../assistant/documents/waha-pdf-staging.service.js';
import { MetaCloudClient } from './meta-cloud.client.js';
import { MetaMediaClient } from './meta-media.client.js';
import { MetaSignatureService } from './meta-signature.service.js';
import { MetaWebhookController } from './meta-webhook.controller.js';
import { WahaDeliveryService } from './waha-delivery.service.js';
import { WahaIdentityService } from './waha-identity.service.js';
import { WahaWebhookController } from './waha-webhook.controller.js';
import { WahaClient } from './waha.client.js';
import { WhatsAppConnectionService } from './whatsapp-connection.service.js';
import { WhatsAppIngressService } from './whatsapp-ingress.service.js';
import { WhatsAppMediaService } from './whatsapp-media.service.js';
import { WhatsAppLinkController } from './whatsapp-link.controller.js';
import { WhatsAppLinkService } from './whatsapp-link.service.js';
import { WhatsAppOutboundService } from './whatsapp-outbound.service.js';
import { WhatsAppSendService } from './whatsapp-send.service.js';

@Module({
  imports: [AuthModule],
  controllers: [MetaWebhookController, WahaWebhookController, WhatsAppLinkController],
  providers: [MetaCloudClient, MetaMediaClient, MetaSignatureService, WahaClient, WahaDeliveryService, WahaIdentityService, WahaPdfStagingService, WhatsAppConnectionService, WhatsAppIngressService, WhatsAppLinkService, WhatsAppMediaService, WhatsAppOutboundService, WhatsAppSendService],
  exports: [MetaCloudClient, MetaMediaClient, WahaClient, WahaDeliveryService, WahaIdentityService, WahaPdfStagingService, WhatsAppConnectionService, WhatsAppLinkService, WhatsAppMediaService, WhatsAppOutboundService, WhatsAppSendService],
})
export class WhatsAppModule {}
