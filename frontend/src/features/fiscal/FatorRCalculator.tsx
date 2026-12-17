import { useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, ShieldCheck } from 'lucide-react';
import { PERMISSION_DENIED_MESSAGE } from '@gestaonf/permissions';
import { api, type CompanyInput } from '../../api/client';
import { currency, moneyCents, normalizeMoney } from '../finance/finance-utils';
import { usePermissions } from '../permissions/usePermissions';
import { calculateFatorR, type FatorRResult } from './fator-r';

const EXPLANATION = 'Fator R é a folha dos últimos 12 meses dividida pela receita bruta do mesmo período. Com 28% ou mais, os serviços do Fator R são tributados pelo Anexo III; abaixo disso, pelo Anexo V.';
const NEAR_THRESHOLD = 'O Fator R está perto de 28%. Pequenas mudanças na folha ou na receita trocam o anexo.';
const OVER_LIMIT = 'Acima de R$ 3,6 milhões o ISS sai do Simples e a tabela muda em 2027. Confira com o seu contador.';
const NO_REVENUE = 'Informe a receita para calcular.';
const INVALID_MONEY = 'Informe um valor válido, como 1.500,00.';
const MONTHS = Array.from({ length: 12 }, (_, index) => 12 - index);

/** Centésimos de ponto percentual para texto com vírgula: 808 vira "8,08". */
const percentText = (hundredths: number) => `${Math.floor(hundredths / 100)},${String(hundredths % 100).padStart(2, '0')}`;
/** O mesmo valor no formato que a API grava: 808 vira "8.08". */
const percentApi = (hundredths: number) => percentText(hundredths).replace(',', '.');
const centsText = (cents: bigint) => currency(`${cents / 100n}.${String(cents % 100n).padStart(2, '0')}`);

type Offer = { kind: 'annex'; annex: 'III' | 'V' } | { kind: 'rate'; hundredths: number };
type Computed = { result: FatorRResult; months: number; rbt12Cents: bigint };

/**
 * Calculadora manual do Fator R (Spec Anexo IV D11, §10). Os dados são digitados; nada é puxado das notas
 * nem gravado sem a confirmação de cada oferta.
 */
export function FatorRCalculator({ companyId }: { companyId: string }) {
  const queryClient = useQueryClient();
  const ids = useId();
  const [months, setMonths] = useState('12');
  const [revenue, setRevenue] = useState('');
  const [payroll, setPayroll] = useState('');
  const [errors, setErrors] = useState<{ revenue?: string; payroll?: string }>({});
  const [computed, setComputed] = useState<Computed | null>(null);
  const [offer, setOffer] = useState<Offer | null>(null);
  const [saved, setSaved] = useState('');
  const company = useQuery({ queryKey: ['company', companyId], queryFn: () => api.company(companyId) });
  const access = usePermissions(companyId);
  const canEdit = access.can('company.edit');
  const isMeEpp = company.data?.simplesNationalOption === '3';
  /** Trava síncrona: `isPending` só muda no próximo render, e um duplo clique em Confirmar passaria duas vezes. */
  const sending = useRef(false);
  const save = useMutation({
    mutationFn: (input: Partial<CompanyInput>) => api.updateCompany(companyId, input),
    onSettled: () => { sending.current = false; },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['company', companyId] });
      setOffer(null);
      setSaved('Dados da empresa atualizados.');
    },
  });

  /** Qualquer edição invalida o resultado: as ofertas só valem para os números que estão na tela. */
  function edit(change: () => void) {
    change(); setComputed(null); setSaved(''); save.reset();
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    setSaved(''); save.reset();
    const revenueValue = normalizeMoney(revenue);
    const payrollValue = normalizeMoney(payroll);
    const next: { revenue?: string; payroll?: string } = {};
    if (revenueValue === null) next.revenue = revenue.trim() ? INVALID_MONEY : NO_REVENUE;
    else if (moneyCents(revenueValue) <= 0n) next.revenue = NO_REVENUE;
    if (payrollValue === null) next.payroll = payroll.trim() ? INVALID_MONEY : 'Informe a folha. Use 0,00 se não houver.';
    setErrors(next);
    if (next.revenue || next.payroll || revenueValue === null || payrollValue === null) { setComputed(null); return; }
    const monthCount = Number(months);
    const revenueCents = moneyCents(revenueValue);
    const result = calculateFatorR({ revenueCents, payrollCents: moneyCents(payrollValue), months: monthCount });
    setComputed({ result, months: monthCount, rbt12Cents: (revenueCents * 12n) / BigInt(monthCount) });
  }

  const result = computed?.result;
  const okResult = result && (result.status === 'OK' || result.status === 'OVER_LIMIT') ? result : null;
  const rate = result?.status === 'OK' ? result.effectiveHundredths : null;

  return <>
    <div className="fiscal-note"><strong>Cálculo manual.</strong> Digite a receita e a folha do período. O GestãoNF não lê as notas nem grava nada sem a sua confirmação. Confirme o resultado com o seu contador.</div>
    <section className="fiscal-card"><h2>Calculadora do Fator R</h2>
      <p>A folha inclui salários, pró-labore, FGTS e a contribuição patronal (CPP) do período.</p>
      <form className="fiscal-form fiscal-form--calculator" onSubmit={submit} noValidate>
        <label>Meses de atividade nos últimos 12 meses<select value={months} onChange={event => edit(() => setMonths(event.target.value))}>
          {MONTHS.map(value => <option key={value} value={value}>{value}</option>)}</select></label>
        <label>Receita bruta no período (R$)<input inputMode="decimal" placeholder="0,00" value={revenue} aria-invalid={errors.revenue ? true : undefined} aria-describedby={errors.revenue ? `${ids}-revenue` : undefined}
          onChange={event => edit(() => { setRevenue(event.target.value); setErrors(value => ({ ...value, revenue: undefined })); })} />
          {errors.revenue && <small id={`${ids}-revenue`} className="field-error">{errors.revenue}</small>}</label>
        <label>Folha no período (R$)<input inputMode="decimal" placeholder="0,00" value={payroll} aria-invalid={errors.payroll ? true : undefined} aria-describedby={errors.payroll ? `${ids}-payroll` : undefined}
          onChange={event => edit(() => { setPayroll(event.target.value); setErrors(value => ({ ...value, payroll: undefined })); })} />
          {errors.payroll && <small id={`${ids}-payroll`} className="field-error">{errors.payroll}</small>}</label>
        <button className="button button--primary">Calcular</button>
      </form>
    </section>
    <section className="fiscal-card fator-r-result" aria-labelledby={`${ids}-result`}><h2 id={`${ids}-result`}>Resultado</h2>
      <div aria-live="polite" className="fator-r-result__live">
        {!computed && <p>Preencha os dados e clique em Calcular.</p>}
        {okResult && computed && <>
          <ul className="fator-r-result__list">
            <li><strong>Fator R: {percentText(okResult.ratioHundredths)}%</strong></li>
            <li><strong>Anexo {okResult.annex}</strong></li>
            {result?.status === 'OK' && <><li>Faixa {result.bracket}</li><li>Alíquota efetiva: {percentText(result.effectiveHundredths)}%</li></>}
            <li>Receita dos últimos 12 meses (RBT12): {centsText(computed.rbt12Cents)}</li>
          </ul>
          {result?.status === 'OVER_LIMIT' && <p className="fiscal-alert fiscal-alert--error"><AlertCircle size={17} />{OVER_LIMIT}</p>}
          {okResult.nearThreshold && <p className="fiscal-alert fiscal-alert--warning"><AlertCircle size={17} />{NEAR_THRESHOLD}</p>}
          <p>{EXPLANATION}</p>
        </>}
        {result?.status === 'NO_REVENUE' && <p>{NO_REVENUE}</p>}
      </div>
      {okResult && computed && <div className="fator-r-result__offers">
        {company.isSuccess && isMeEpp && (canEdit ? <>
          <button type="button" className="button button--secondary" onClick={() => setOffer({ kind: 'annex', annex: okResult.annex })}>Gravar Anexo {okResult.annex} como anexo atual dos serviços do Fator R da empresa</button>
          {rate !== null && <button type="button" className="button button--secondary" onClick={() => setOffer({ kind: 'rate', hundredths: rate })}>Usar {percentText(rate)}% como alíquota do Simples da empresa</button>}
        </> : <p>{PERMISSION_DENIED_MESSAGE}</p>)}
      </div>}
      {saved && <p className="fiscal-alert fiscal-alert--success" role="status"><ShieldCheck size={17} />{saved}</p>}
      {save.isError && !offer && <p className="fiscal-alert fiscal-alert--error" role="alert"><AlertCircle size={17} />{save.error instanceof Error ? save.error.message : 'Não foi possível salvar. Tente novamente.'}</p>}
    </section>
    {offer && <OfferDialog offer={offer} currentRate={company.data?.simplesTotalTaxPercent ?? null} currentAnnex={company.data?.fatorRAnnex ?? null}
      busy={save.isPending} error={save.isError ? (save.error instanceof Error ? save.error.message : 'Não foi possível salvar. Tente novamente.') : ''}
      onCancel={() => { if (!save.isPending) { save.reset(); setOffer(null); } }}
      onConfirm={() => {
        if (sending.current) return;
        sending.current = true;
        save.mutate(offer.kind === 'annex' ? { fatorRAnnex: offer.annex } : { simplesTotalTaxPercent: percentApi(offer.hundredths) });
      }} />}
  </>;
}

function OfferDialog({ offer, currentRate, currentAnnex, busy, error, onCancel, onConfirm }: {
  offer: Offer; currentRate: string | null; currentAnnex: 'III' | 'V' | null; busy: boolean; error: string; onCancel: () => void; onConfirm: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const textId = useId();
  useLayoutEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  const title = offer.kind === 'annex' ? `Gravar o Anexo ${offer.annex} na empresa?` : `Usar ${percentText(offer.hundredths)}% como alíquota do Simples?`;
  const text = offer.kind === 'annex'
    ? `O anexo atual dos serviços do Fator R da empresa ${currentAnnex ? `passa de Anexo ${currentAnnex} para` : 'passa a ser'} Anexo ${offer.annex}. É um dado informativo: ele não vai na nota.`
    : `A Alíquota do Simples Nacional (tributos aproximados) da empresa ${currentRate ? `passa de ${currentRate.replace('.', ',')}% para` : 'passa a ser'} ${percentText(offer.hundredths)}%. Ela vale nas próximas notas, exceto nas que usam um controle de tributação com alíquota própria.`;
  return <dialog ref={ref} className="fiscal-series-dialog" aria-labelledby={titleId} aria-describedby={textId} onCancel={event => { event.preventDefault(); onCancel(); }}>
    <h2 id={titleId}>{title}</h2>
    <p id={textId} className="fiscal-series-dialog__hint">{text}</p>
    {error && <p className="fiscal-alert fiscal-alert--error" role="alert"><AlertCircle size={17} />{error}</p>}
    <footer>
      <button type="button" className="button button--secondary" onClick={onCancel} disabled={busy}>Cancelar</button>
      <button type="button" className="button button--primary" onClick={onConfirm} disabled={busy}>{busy ? 'Salvando...' : 'Confirmar'}</button>
    </footer>
  </dialog>;
}
