import { useEffect, useId, useRef, useState } from 'react';
import type { SaleItem } from '../../api/client';
import { fieldIds, type ItemLine } from './sale-draft';

type Estimate = SaleItem['withholdingEstimate'];
const brl = (value: string) => new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(Number(value));
const rateLabel = (rate: string | null) => rate && Number(rate) > 0 ? `${Number(rate).toLocaleString('pt-BR', { maximumFractionDigits: 4 })}%` : 'sem retenção';
const CONTRACT_HINT = 'Marque só se o contrato com o cliente traz esses valores. Sem isso, a Receita exige uma base mínima.';

/**
 * Retenção de INSS do item da categoria 14 (Spec Anexo IV §11, D4, D7). Painel como disclosure, sem modal.
 * Nenhuma conta de dinheiro aqui: os valores estimados vêm do servidor (`withholdingEstimate`).
 */
export function SaleInssRow({ line, inheritedRate, nationalTaxCode, estimate, disabled, error, onPatch }: {
  line: ItemLine; inheritedRate: string | null; nationalTaxCode: string | null; estimate: Estimate; disabled: boolean; error: string | null;
  onPatch: (patch: Partial<ItemLine>, immediately?: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const firstField = useRef<HTMLInputElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (open) firstField.current?.focus();
    else if (wasOpen.current) button.current?.focus();
    wasOpen.current = open;
  }, [open]);
  const rate = line.inssRatePercent !== null && line.inssRatePercent.trim() !== '' ? line.inssRatePercent.replace(',', '.') : inheritedRate;
  const retains = !!rate && Number(rate) > 0;
  const cleaning = !!nationalTaxCode?.startsWith('0710');
  const errorId = `${panelId}-rate-error`;
  return <div className="sale-inss">
    <div className="sale-inss__line">
      <span>Retenção de INSS: {rateLabel(rate)}</span>
      <button ref={button} type="button" className="sale-inss__toggle" aria-expanded={open} aria-controls={panelId} disabled={disabled} onClick={() => setOpen(current => !current)}>Alterar</button>
    </div>
    {open && <div id={panelId} role="group" aria-label={`Retenção de INSS de ${line.name}`} className="sale-inss__panel">
      <label className="sale-item-input"><span>Percentual (%)</span><input ref={firstField} id={fieldIds.inssRate(line.key)} inputMode="decimal" placeholder={inheritedRate ? String(Number(inheritedRate)) : '0'}
        aria-label={`Percentual de INSS de ${line.name}`} aria-invalid={error ? true : undefined} aria-describedby={error ? errorId : undefined} value={line.inssRatePercent ?? ''} disabled={disabled}
        onChange={event => onPatch({ inssRatePercent: event.target.value })} />
        {error && <small id={errorId} className="sale-field-error" role="alert">{error}</small>}</label>
      <label className="sale-item-input"><span>Materiais (R$)</span><input id={fieldIds.inssMaterials(line.key)} inputMode="decimal" aria-label={`Materiais de ${line.name} (R$)`} value={line.inssMaterialsAmount} disabled={disabled}
        onChange={event => onPatch({ inssMaterialsAmount: event.target.value })} /></label>
      <label className="sale-item-input"><span>Equipamentos (R$)</span><input id={fieldIds.inssEquipment(line.key)} inputMode="decimal" aria-label={`Equipamentos de ${line.name} (R$)`} value={line.inssEquipmentAmount} disabled={disabled}
        onChange={event => onPatch({ inssEquipmentAmount: event.target.value })} /></label>
      <div className="sale-inss__checks">
        <label className="sale-inss__check"><input type="checkbox" checked={line.inssContractItemized} disabled={disabled} aria-describedby={`${panelId}-contract-hint`}
          onChange={event => onPatch({ inssContractItemized: event.target.checked, ...(event.target.checked ? { inssHospitalCleaning: false } : {}) }, true)} /> Valores de materiais e equipamentos discriminados no contrato</label>
        <small id={`${panelId}-contract-hint`} className="sale-field-hint">{CONTRACT_HINT}</small>
        {cleaning && !line.inssContractItemized && <label className="sale-inss__check"><input type="checkbox" checked={line.inssHospitalCleaning} disabled={disabled}
          onChange={event => onPatch({ inssHospitalCleaning: event.target.checked }, true)} /> Limpeza hospitalar</label>}
      </div>
    </div>}
    {estimate ? <ul className="sale-inss__summary" aria-label={`Retenções estimadas de ${line.name}`}>
      <li>INSS retido: {brl(estimate.inssAmount)}</li>
      <li>ISS retido: {brl(estimate.issAmount)}</li>
      <li><strong>Valor estimado a receber: {brl(estimate.estimatedNet)}</strong></li>
    </ul> : retains && <p className="sale-field-hint sale-inss__pending">Calculado ao salvar</p>}
  </div>;
}
