export interface ProposalSnapshot {
  templateVersion: 1 | 2 | 3; proposalId: string; proposalCode: string; currency: 'BRL'; issuedAt: string;
  /** Contato do emitente (telefone, e-mail, endereço formatado) congelado a partir da versão 3; nas anteriores, ausente. */
  issuer: { name: string; legalName: string | null; taxId: string | null; phone?: string | null; email?: string | null; address?: string | null };
  /** Telefone do cliente congelado a partir da versão 3; nas anteriores, ausente. */
  recipient: { customerId: string; name: string; kind: string | null; organization: string | null; email: string | null; taxId: string | null; phone?: string | null };
  subtotalAmount: string; discountAmount: string; totalAmount: string;
  items: Array<{ serviceId: string; serviceNameSnapshot: string; descriptionSnapshot: string | null; unitLabelSnapshot: string;
    nationalTaxCodeSnapshot: string | null; nbsCodeSnapshot: string | null; quantity: string; unitPrice: string;
    grossAmount: string; discountType: string; discountInput: string; discountAmount: string; totalAmount: string }>;
}
