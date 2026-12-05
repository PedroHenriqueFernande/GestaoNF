import { useId } from 'react';
import type { Company } from '../api/client';
import type { CompanySelection } from './company-filter';

type CommonProps = { companies: readonly Company[]; label?: string; disabled?: boolean; className?: string; announcement?: string };
type QueryProps = CommonProps & {
  mode?: 'consolidated' | 'single'; value: CompanySelection; onChange: (value: CompanySelection) => void;
  hideWhenSingle?: boolean;
};
type CreationProps = CommonProps & {
  mode: 'creation'; value: string; onChange: (companyId: string) => void;
  /** Visibilidade decidida pela quantidade acessível, independentemente dos destinos. */
  hidden?: boolean;
};

export function CompanyFilter(props: QueryProps | CreationProps) {
  const id = useId();
  const { companies, mode = 'consolidated', label = 'Empresa', disabled, className, announcement } = props;
  if (props.mode === 'creation' ? props.hidden : mode === 'consolidated' && props.hideWhenSingle && companies.length <= 1) return announcement ? <span role="status">{announcement}</span> : null;
  const value = props.mode === 'creation' ? props.value : props.value === 'ALL' ? (mode === 'single' ? companies[0]?.id ?? '' : 'ALL') : props.value.companyId;
  return <div className={className}>
    <label htmlFor={id}>{label}</label>
    <select id={id} value={value} disabled={disabled} required={mode === 'creation' && companies.length > 1} onChange={event => {
      if (props.mode === 'creation') props.onChange(event.target.value);
      else props.onChange(event.target.value === 'ALL' ? 'ALL' : { companyId: event.target.value });
    }}>
      {mode === 'consolidated' && <option value="ALL">Todas as empresas</option>}
      {mode === 'creation' && <option value="">Selecione uma empresa</option>}
      {companies.map(company => <option key={company.id} value={company.id}>{company.tradeName}</option>)}
    </select>
    {announcement && <span role="status">{announcement}</span>}
  </div>;
}
