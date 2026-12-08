import { describe, expect, it } from 'vitest';
import { NFSE_CANCEL_SALE_PERMISSION_MESSAGE, PERMISSIONS } from './index.js';
import { SCREENS, canOpenScreen } from './screens.js';

describe('Configurações (Spec Configurações)', () => {
  it('tem tela /config fora do menu, aberta a qualquer membro', () => {
    expect(SCREENS.settings).toEqual({ path: '/config', label: 'Configurações', group: null, menu: false, requires: 'ANY_MEMBER' });
    expect(canOpenScreen({ accountOwner: false, permissions: new Set() }, 'settings')).toBe(true);
  });
  it('mensagem própria do D17, exata', () => {
    expect(NFSE_CANCEL_SALE_PERMISSION_MESSAGE).toBe('Você não tem permissão para excluir vendas. Com a opção "Cancelar nota cancela venda" ligada, cancelar esta nota também exclui a venda. Para cancelar só a nota, a opção precisa ser desmarcada em Configurações.');
  });
  it('o catálogo não muda: sales.nfse_cancel continua dependendo só de sales.access (D17)', () => {
    expect(PERMISSIONS['sales.nfse_cancel']).toEqual({ label: 'Cancelar NFS-e', requires: ['sales.access'] });
  });
});
