import { describe, expect, it } from 'vitest';
import { dpsIdentifier, fiscalTimestamp } from '../src/fiscal/nfse-contract.js';
import { CANCELLATION_EVENT, eventIdentifier } from '../src/fiscal/nfse-event-contract.js';
import { gzipSync } from 'node:zlib';
import { dpsLookupPath, eventLookupPath, extractEventXml } from '../src/fiscal/nfse-national.client.js';

// Rotas conferidas no Swagger da SEFIN Nacional (Produção Restrita) em 07/12/2026.
describe('rotas de consulta da SEFIN Nacional', () => {
  it('consulta a DPS pelos 42 dígitos, sem o prefixo DPS do atributo Id', () => {
    const identifier = dpsIdentifier('5300108', '70466849000130', 1, '1');
    expect(identifier).toBe('DPS530010827046684900013000001000000000000001');
    expect(dpsLookupPath(identifier)).toBe('/dps/530010827046684900013000001000000000000001');
  });

  it('escreve dhEmi/dhEvento no horário de Brasília com -03:00 (E0008 com UTC)', () => {
    expect(fiscalTimestamp(new Date('2026-12-07T20:38:56.789Z'))).toBe('2026-12-07T17:38:56-03:00');
    // Virada do dia: 01:30 UTC ainda é o dia anterior em Brasília.
    expect(fiscalTimestamp(new Date('2026-12-08T01:30:00Z'))).toBe('2026-12-07T22:30:00-03:00');
  });

  it('aceita a chave de acesso com código alfanumérico que a SEFIN gera', () => {
    const accessKey = '530010822704668490001300000000000001261200001BZXU5';
    expect(eventIdentifier(accessKey)).toBe(`PRE${accessKey}101101`);
    expect(() => eventIdentifier('530010822704668490001300000000000001261200001bzxu5')).toThrow();
  });

  it('consulta o cancelamento por tipo de evento e número sequencial 1', () => {
    const accessKey = '5'.repeat(50);
    expect(eventLookupPath(accessKey, CANCELLATION_EVENT)).toBe(`/nfse/${accessKey}/eventos/101101/1`);
  });

  it('extrai o evento da consulta, que vem em eventos[0].arquivoXml com Base64 duplo', () => {
    const xml = '<evento versao="1.02"/>';
    const swaggerField = gzipSync(Buffer.from(xml)).toString('base64');
    expect(extractEventXml({ eventoXmlGZipB64: swaggerField })).toBe(xml);
    expect(extractEventXml({ eventos: [{ arquivoXml: Buffer.from(swaggerField).toString('base64'), tipoEvento: 101101 }] })).toBe(xml);
    expect(extractEventXml({ eventos: [] })).toBeNull();
  });
});
