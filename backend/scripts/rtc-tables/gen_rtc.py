# Gera os JSON das tabelas oficiais de IBS/CBS usadas por backend/src/fiscal/ibs-cbs-tables.ts (Spec IBS/CBS do Simples, secao 7).
# Ferramenta de manutencao: NAO roda na aplicacao e nao e importada por ela. Nova versao das tabelas = nova pasta + teste de carga (Spec R5).
#
# Uso:
#   python -I gen_rtc.py <anexo7.xlsx> <anexo8.xlsx> <pasta-saida> <data AAAA-MM-DD> [lista-cacheada.json] [consultas-cacheadas.json]
#     anexo7.xlsx   Anexo VII (indicadores de operacao, cIndOp) baixado do portal gov.br/nfse
#     anexo8.xlsx   Anexo VIII (correlacao item x NBS x atividade x cIndOp x cClassTrib), aba "tabela geral"
#     pasta-saida   ex.: backend/src/fiscal/contracts/rtc-20261216 (a pasta precisa existir)
#     data          data de vigencia consultada na calculadora CBS/IBS (parametro "data" da API)
#     lista-cacheada.json      opcional: resposta salva de .../classificacoes-tributarias/cbs-ibs?data=<data> (sem ela, consulta ao vivo)
#     consultas-cacheadas.json opcional: respostas salvas da consulta por codigo (.../cbs-ibs/NFSE/<codigo>?data=<data>). Codigos que nao
#                              estiverem nele sao consultados ao vivo e gravados no mesmo arquivo, que serve de evidencia (hash no manifest).
#
# Reproducao exata da versao rtc-20261216 (a partir da raiz do repositorio; os dois arquivos de evidencia ficam em backend/scripts/rtc-tables/evidence-rtc-20261216/):
#   python -I backend/scripts/rtc-tables/gen_rtc.py <anexo7.xlsx> <anexo8.xlsx> backend/src/fiscal/contracts/rtc-20261216 2027-01-04 \
#     backend/scripts/rtc-tables/evidence-rtc-20261216/lista-classificacoes-2027-01-04.json backend/scripts/rtc-tables/evidence-rtc-20261216/consultas-por-codigo-2027-01-04.json
#
# Dependencia: openpyxl. A calculadora CBS/IBS (piloto-cbs.tributos.gov.br) fica atras de um WAF: a consulta por codigo pode falhar. Nesse caso
# requiresGroup/requiresRegular/allowsDeferral ficam nulos ("nao conferido") e o manifest lista os codigos. Cada flag so recebe valor quando a
# chave existe na resposta; chave ausente = null. O teste de carga de ibs-cbs-tables.test.ts exige as flags dos codigos aceitos (D8).
import sys, json, re, hashlib, subprocess, datetime, os, time, openpyxl
a7, a8, out, day = sys.argv[1:5]
cached_list = sys.argv[5] if len(sys.argv) > 5 else None
cached_queries = sys.argv[6] if len(sys.argv) > 6 else None
def sha(p): return hashlib.sha256(open(p, 'rb').read()).hexdigest()
now = lambda: datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
inc = {'Estabelecimento do Prestador/Fornecedor': 'PROVIDER_ESTABLISHMENT', 'Local da Prestação': 'SERVICE_PLACE', 'Endereço do Tomador/Adquirente': 'CUSTOMER_ADDRESS', 'Endereço do Destinatário': 'RECIPIENT_ADDRESS'}
ws = openpyxl.load_workbook(a7, data_only=True).worksheets[0]
ops = []
for r in ws.iter_rows(min_row=2, values_only=True):
    if not r[0]: continue
    ops.append({'code': str(r[0]).strip(), 'label': str(r[1]).strip(), 'place': str(r[3] or '').strip(), 'nfse': str(r[7] or '').strip() == 'S', 'incidence': inc.get(str(r[9] or '').strip(), 'OTHER')})
ws = openpyxl.load_workbook(a8, data_only=True)['tabela geral']
vals = {}
for row in ws.iter_rows(min_row=2):
    for c in row: vals[(c.row, c.column)] = c.value
for mr in ws.merged_cells.ranges:
    v = ws.cell(mr.min_row, mr.min_col).value
    for rr in range(mr.min_row, mr.max_row + 1):
        for cc in range(mr.min_col, mr.max_col + 1): vals[(rr, cc)] = v
corr, seen = [], set()
discarded = {}  # motivo -> {'count': n, 'items': {item: n}}
def discard(reason, item):
    d = discarded.setdefault(reason, {'count': 0, 'items': {}}); d['count'] += 1
    k = str(item).strip() if item else '(vazio)'; d['items'][k] = d['items'].get(k, 0) + 1
duplicates = 0
for rr in range(2, ws.max_row + 1):
    item, nbs, atv, op, cls = (vals.get((rr, c)) for c in (1, 3, 5, 7, 9))
    if not item or not nbs or not op or not cls:
        if any(v for v in (item, nbs, op, cls)): discard('celula obrigatoria vazia (item, NBS, cIndOp ou cClassTrib)', item)
        continue
    nbs9 = re.sub(r'\D', '', str(nbs)); item4 = str(item).strip()
    if len(nbs9) != 9: discard('NBS sem 9 digitos', item); continue
    if not re.fullmatch(r'\d{2}\.\d{2}', item4): discard('item fora do formato NN.NN (ex.: subitens NN.NN.NN)', item); continue
    a = str(atv).strip(); a = a.zfill(2) if a.isdigit() else None
    key = (item4, nbs9, a, str(op).strip().zfill(6), str(cls).strip().zfill(6))
    if key in seen: duplicates += 1; continue
    seen.add(key); corr.append({'item': key[0], 'nbs': key[1], 'simplesActivity': key[2], 'operationIndicator': key[3], 'classCode': key[4]})
base = 'https://piloto-cbs.tributos.gov.br/servico/calculadora-consumo/api/calculadora/dados-abertos/classificacoes-tributarias'
def get(u):
    time.sleep(2)  # o WAF da calculadora rejeita rajadas de consultas
    body = subprocess.run(['curl', '-sS', '-m', '60', '-A', 'Mozilla/5.0', u], capture_output=True, check=True).stdout
    text = body.decode('utf-8')
    if not text.strip().startswith(('{', '[')): raise RuntimeError('resposta nao JSON (WAF: Request Rejected)' if 'Request Rejected' in text else 'resposta nao JSON')
    return json.loads(text)
allc = {c['codigo']: c for c in (json.load(open(cached_list, encoding='utf-8')) if cached_list else get(f'{base}/cbs-ibs?data={day}'))}
queries = json.load(open(cached_queries, encoding='utf-8')) if cached_queries and os.path.exists(cached_queries) else {}
classes, failed = [], []
for code in sorted({c['classCode'] for c in corr}):
    c = allc.get(code)
    if not c:
        classes.append({'code': code, 'cst': code[:3], 'label': None, 'nfse': False, 'requiresGroup': None, 'requiresRegular': None, 'allowsDeferral': None}); failed.append(code); continue
    q = queries.get(code)
    if q is None or q.get('response') is None:
        try: q = {'queriedAt': now(), 'response': get(f'{base}/cbs-ibs/NFSE/{code}?data={day}')}
        except Exception as e: q = {'queriedAt': now(), 'response': None, 'error': str(e)[:200]}
        queries[code] = q
    d = q['response'] if isinstance(q.get('response'), dict) and q['response'] else None
    if d is None: failed.append(code)
    nfse = any(x.get('sigla') == 'NFS-e' for x in c.get('tiposDfeClassificacao', []))
    flag = lambda k: (bool(d[k]) if d is not None and k in d else None)  # so com a chave presente na resposta
    classes.append({'code': code, 'cst': code[:3], 'label': c['descricao'], 'nfse': nfse, 'requiresGroup': flag('exigeGrupoIbsCbs'), 'requiresRegular': flag('exigeGrupoTributacaoRegular'), 'allowsDeferral': flag('permiteDiferimento')})
if cached_queries: json.dump(dict(sorted(queries.items())), open(cached_queries, 'w', encoding='utf-8', newline='\n'), ensure_ascii=False, indent=1)
for name, data in (('operation-indicators.json', ops), ('correlation.json', corr), ('class-codes.json', classes)):
    json.dump(data, open(f'{out}/{name}', 'w', encoding='utf-8', newline='\n'), ensure_ascii=False, indent=1)
class_source = {'file': 'class-codes.json', 'from': f'Calculadora CBS/IBS, dados abertos, data de vigencia {day}: lista geral (cbs-ibs) e consulta por codigo (cbs-ibs/NFSE/<codigo>)', 'url': base,
  'method': 'GET via curl (User-Agent Mozilla/5.0) em ' + (now() if not cached_queries else 'datas registradas em cada resposta de evidencia (queriedAt)'),
  'consultaPorCodigoFalhou': failed, 'limitation': 'codigos em consultaPorCodigoFalhou ficaram com flags nulas (WAF ou resposta vazia na consulta)' if failed else None}
if cached_list: class_source['listSha256'] = sha(cached_list); class_source['listEvidence'] = os.path.basename(cached_list)
if cached_queries: class_source['queriesSha256'] = sha(cached_queries); class_source['queriesEvidence'] = os.path.basename(cached_queries)
json.dump({'generatedOn': datetime.date.today().isoformat(), 'calculatorDataDate': day, 'sources': [
  {'file': 'operation-indicators.json', 'from': 'Anexo VII IndOp IBSCBS v1.03.00 (NT 009)', 'url': 'https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica/rtc/anexovii-indop_ibscbs_v1-03-00-nt009.xlsx/@@download/file', 'sha256': sha(a7)},
  {'file': 'correlation.json', 'from': 'Anexo VIII Correlação v1.02.00 (26/10/2026), aba tabela geral, células mescladas propagadas', 'url': 'https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica/rtc/anexo_viii-tabela-correlacao-v01-02-00-20261026.xlsx/@@download/file', 'sha256': sha(a8)},
  class_source],
  'correlationRows': {'kept': len(corr), 'duplicatesRemoved': duplicates, 'discarded': {k: {'count': v['count'], 'items': dict(sorted(v['items'].items()))} for k, v in discarded.items()}},
  'howToRegenerate': 'python -I backend/scripts/rtc-tables/gen_rtc.py <anexo7.xlsx> <anexo8.xlsx> backend/src/fiscal/contracts/rtc-20261216 2027-01-04 backend/scripts/rtc-tables/evidence-rtc-20261216/lista-classificacoes-2027-01-04.json backend/scripts/rtc-tables/evidence-rtc-20261216/consultas-por-codigo-2027-01-04.json'},
  open(f'{out}/manifest.json', 'w', encoding='utf-8', newline='\n'), ensure_ascii=False, indent=1)
print(len(ops), len(corr), len(classes), 'falhas:', failed, 'descartadas:', {k: v['count'] for k, v in discarded.items()}, 'duplicadas:', duplicates)
