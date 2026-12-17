import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { FiscalController } from '../src/fiscal/fiscal.controller.js';
import { isOfficialNbsCode } from '../src/fiscal/nfse-contract.js';
import { ACCEPTED_CLASS_CODES, ACCEPTED_OPERATION_INDICATORS, IBS_CBS_TABLES_VERSION, classCodeOf, combinationsFor, cstOf, ibsCbsOptions,
  isAcceptedClassCode, isAcceptedOperationIndicator, isListedCombination, operationIndicatorOf, requiresCustomerAddress, taxItemOf, uniqueCombination } from '../src/fiscal/ibs-cbs-tables.js';

const pairs = (n: string, b: string) => combinationsFor(n, b).map(c => [c.operationIndicatorCode, c.classCode]);

const table = <T>(file: string) => JSON.parse(readFileSync(new URL(`../src/fiscal/contracts/${IBS_CBS_TABLES_VERSION}/${file}`, import.meta.url), 'utf8')) as T;

describe('carga das tabelas oficiais (rtc-20261216)', () => {
  const indicators = table<Array<{ code: string }>>('operation-indicators.json');
  const classes = table<Array<{ code: string; cst: string }>>('class-codes.json');
  const correlation = table<Array<{ item: string; nbs: string; operationIndicator: string; classCode: string }>>('correlation.json');
  it('contagens da versão publicada', () => {
    expect(indicators).toHaveLength(40);
    expect(correlation).toHaveLength(1415);
    expect(classes).toHaveLength(30);
  });
  it('formato dos campos da correlação', () => {
    for (const row of correlation) {
      expect(row.nbs, row.nbs).toMatch(/^\d{9}$/);
      expect(row.item, row.item).toMatch(/^\d{2}\.\d{2}$/);
    }
  });
  it('todo cIndOp e cClassTrib da correlação existe nas outras tabelas', () => {
    const operationCodes = new Set(indicators.map(i => i.code));
    const classCodes = new Set(classes.map(c => c.code));
    for (const row of correlation) {
      expect(operationCodes.has(row.operationIndicator), row.operationIndicator).toBe(true);
      expect(classCodes.has(row.classCode), row.classCode).toBe(true);
    }
    for (const c of classes) expect(c.cst, c.code).toBe(c.code.slice(0, 3));
  });
});

describe('tabelas oficiais IBS/CBS', () => {
  it('todo código aceito existe nas tabelas e cumpre D7/D8', () => {
    for (const code of ACCEPTED_OPERATION_INDICATORS) expect(operationIndicatorOf(code)?.nfse, code).toBe(true);
    for (const code of ACCEPTED_CLASS_CODES) {
      const c = classCodeOf(code);
      expect(c?.nfse, code).toBe(true);
      expect(['000', '200'], code).toContain(c?.cst);
      expect(c?.requiresGroup, code).toBe(true);
      expect(c?.requiresRegular, code).toBe(false);
    }
    expect(ACCEPTED_CLASS_CODES.size).toBe(20);
  });
  it('item da LC 116 e CST', () => {
    expect(taxItemOf('010101')).toBe('01.01');
    expect(taxItemOf('170101')).toBe('17.01');
    expect(cstOf('200043')).toBe('200');
  });
  it('combinações aceitas com casos reais', () => {
    expect(pairs('010101', '115029000')).toEqual([['100301', '000001'], ['100301', '200043'], ['100301', '200044']]);
    expect(pairs('140101', '120011000')).toEqual([['050101', '000001'], ['050102', '000001']]);
    expect(pairs('040101', '123012200')).toEqual([['030101', '200029'], ['030102', '200029'], ['100301', '200029']]);
    expect(pairs('999999', '000000000')).toEqual([]);
    expect(uniqueCombination('170101', '110014000')).toMatchObject({ operationIndicatorCode: '100301', classCode: '000001', cst: '000', requiresCustomerAddress: true });
    expect(uniqueCombination('100101', '109059000')).toMatchObject({ operationIndicatorCode: '100301', classCode: '000001' });
    expect(uniqueCombination('010101', '115029000')).toBeNull();
  });
  it('aceitação, endereço e correlação', () => {
    expect(isAcceptedOperationIndicator('100301')).toBe(true);
    expect(isAcceptedOperationIndicator('010101')).toBe(false);
    expect(isAcceptedClassCode('200052')).toBe(true);
    for (const code of ['011001', '400001', '820001']) expect(isAcceptedClassCode(code), code).toBe(false);
    expect(requiresCustomerAddress('100301')).toBe(true);
    expect(requiresCustomerAddress('100101')).toBe(true);
    expect(requiresCustomerAddress('030101')).toBe(false);
    expect(isListedCombination('170101', '110014000', '100301', '000001')).toBe(true);
    expect(isListedCombination('170101', '110014000', '100301', '200052')).toBe(false);
  });
  it('resposta das opções', () => {
    expect(ibsCbsOptions('170101', '110014000')).toMatchObject({ tablesVersion: IBS_CBS_TABLES_VERSION, unique: true,
      combinations: [expect.objectContaining({ operationIndicatorLabel: expect.any(String), classLabel: expect.any(String) })] });
  });
  it('NBS aceitos: Anexo B ou Anexo VIII (D20)', () => {
    expect(isOfficialNbsCode('115013000')).toBe(true); // só no Anexo VIII; autorizada no T0.1
    expect(isOfficialNbsCode('115021000')).toBe(true);
    expect(isOfficialNbsCode('120012000')).toBe(true); // só no Anexo B
    expect(isOfficialNbsCode('123456789')).toBe(false); // 999999999 consta do Anexo B (código genérico), por isso não serve de exemplo
  });
});

describe('endpoint de opções', () => {
  it('GET /fiscal/ibs-cbs/options valida parâmetros e devolve o contrato', () => {
    const controller = new FiscalController({} as never);
    expect(controller.ibsCbsOptions({ nationalTaxCode: '170101', nbsCode: '110014000' })).toMatchObject({ unique: true });
    expect(() => controller.ibsCbsOptions({ nationalTaxCode: '17010', nbsCode: '110014000' })).toThrow();
    expect(controller.ibsCbsOptions({ nationalTaxCode: '999999', nbsCode: '000000000' }).combinations).toEqual([]);
  });
});
