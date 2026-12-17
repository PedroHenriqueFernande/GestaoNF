import { Inject, Injectable } from '@nestjs/common';
import { CompanyLogoService } from '../companies/company-logo.service.js';
import { ProposalsService } from './proposals.service.js';
import { prepareLogo, renderProposalPdf } from './proposal-pdf.js';
import type { CrmContext } from './crm.schemas.js';

@Injectable()
export class ProposalDocumentService {
  constructor(@Inject(ProposalsService) private readonly proposals: ProposalsService, @Inject(CompanyLogoService) private readonly logos: CompanyLogoService) {}
  async pdf(ctx: CrmContext, id: string) {
    const { snapshot: s, draft, companyId, hasLogo, timezone, workOrderNumber } = await this.proposals.document(ctx, id);
    const source = hasLogo ? await this.logos.readDocumentLogo(companyId) : null;
    const logo = source ? await prepareLogo(source) : null;
    const bytes = await renderProposalPdf({
      code: s.proposalCode, issuedAt: s.issuedAt, timezone, draft, workOrderNumber, logo,
      issuer: { name: s.issuer.name, legalName: s.issuer.legalName, taxId: s.issuer.taxId, phone: s.issuer.phone ?? null, email: s.issuer.email ?? null, address: s.issuer.address ?? null },
      recipient: { name: s.recipient.name, organization: s.recipient.organization, taxId: s.recipient.taxId, email: s.recipient.email, phone: s.recipient.phone ?? null },
      items: s.items.map(i => ({ name: i.serviceNameSnapshot, description: i.descriptionSnapshot, quantity: i.quantity, unitLabel: i.unitLabelSnapshot,
        unitPrice: i.unitPrice, discountAmount: i.discountAmount, totalAmount: i.totalAmount })),
      subtotalAmount: s.subtotalAmount, discountAmount: s.discountAmount, totalAmount: s.totalAmount,
    });
    return { bytes, filename: `${s.proposalCode}${draft ? '-rascunho' : ''}.pdf` };
  }
}
