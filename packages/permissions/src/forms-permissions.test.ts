import { describe, expect, it } from 'vitest';
import { PERMISSION_KEYS, PERMISSION_TOPICS, PERMISSIONS } from './catalog.js';
import { closure, validate } from './graph.js';

const formKeys = ['forms.access', 'forms.create', 'forms.edit', 'forms.delete'] as const;

describe('permissões de Formulários', () => {
  it('registra as quatro permissões com acesso independente do CRM', () => {
    expect(PERMISSION_KEYS).toEqual(expect.arrayContaining([...formKeys]));
    expect(PERMISSIONS['forms.access'].requires).toEqual([]);
    for (const key of ['forms.create', 'forms.edit', 'forms.delete'] as const) {
      expect(PERMISSIONS[key].requires).toEqual(['forms.access']);
    }
    expect([...closure(['forms.delete'])].sort()).toEqual(['forms.access', 'forms.delete']);
  });

  it('valida acesso e criação sem CRM e exige acesso para criar', () => {
    expect(validate(['forms.access', 'forms.create'])).toEqual({
      ok: true,
      permissions: ['forms.access', 'forms.create'],
    });
    expect(validate(['forms.create'])).toEqual({
      ok: false,
      code: 'PERMISSION_DEPENDENCY_MISSING',
      missing: [{ permission: 'forms.create', requires: 'forms.access' }],
    });
  });

  it('apresenta a área Formulários no CRM depois de Propostas', () => {
    const crm = PERMISSION_TOPICS.find((topic) => topic.id === 'crm');
    expect(crm?.areas.map((area) => area.id)).toEqual(['crm', 'agenda', 'proposals', 'forms']);
    expect(crm?.areas[3]).toMatchObject({ label: 'Formulários', keys: formKeys });
  });
});
