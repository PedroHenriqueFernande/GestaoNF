import { describe, expect, it } from 'vitest';
import { PERMISSIONS, topicKeys } from './catalog.js';
import { SCREENS, canOpenScreen } from './screens.js';

describe('Envio de XML ao contador', () => {
  it('tem chave própria no tópico Fiscal, sem dependências', () => {
    expect(PERMISSIONS['fiscal.xml_export']).toEqual({ label: 'Envio de XML ao contador', requires: [] });
    expect(topicKeys('fiscal')).toContain('fiscal.xml_export');
  });
  it('tem tela no grupo Fiscal em /envioxml', () => {
    expect(SCREENS['fiscal-xml']).toEqual({ path: '/envioxml', label: 'Envio de XML', group: 'fiscal', menu: true, requires: 'fiscal.xml_export' });
  });
  it('só abre com a chave', () => {
    expect(canOpenScreen({ accountOwner: false, permissions: new Set(['fiscal.xml_export']) }, 'fiscal-xml')).toBe(true);
    expect(canOpenScreen({ accountOwner: false, permissions: new Set(['fiscal.series']) }, 'fiscal-xml')).toBe(false);
  });
});
