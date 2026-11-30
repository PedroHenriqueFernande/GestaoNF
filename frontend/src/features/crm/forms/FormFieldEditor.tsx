import { memo } from 'react';
import { ArrowDown, ArrowUp, Trash2 } from 'lucide-react';
import type { FormFieldDef, SystemFormField } from '../../../api/client';
import { FIELD_KINDS, FIXED_FIELD_COUNT, isFieldKind, KIND_LABELS, MAX_OPTIONS, type DraftAction } from './form-builder-state';

type Props = {
  field: FormFieldDef; index: number; total: number; dispatch: (action: DraftAction) => void; readOnly: boolean;
};

const FIXED_NAMES: Record<SystemFormField['id'], string> = { name: 'Nome', phone: 'Telefone', email: 'E-mail' };

export const FormFieldEditor = memo(function FormFieldEditor({ field, index, total, dispatch, readOnly }: Props) {
  const fixed = 'system' in field;
  const position = index - FIXED_FIELD_COUNT + 1;
  const label = field.label.trim() || (fixed ? FIXED_NAMES[field.id] : `campo ${position}`);
  return <fieldset className={fixed ? 'form-builder__field-editor form-builder__field-editor--fixed' : 'form-builder__field-editor'} disabled={readOnly}>
    <legend>{fixed ? FIXED_NAMES[field.id] : `Campo ${position} · ${KIND_LABELS[field.kind]}`}</legend>
    <label className="field"><span>Título do campo</span><input value={field.label} maxLength={200} required
      onChange={(event) => dispatch({ type: 'fieldText', id: field.id, key: 'label', value: event.target.value })} /></label>
    {fixed ? null : <>
      <div className="form-builder__field-meta">
        <label className="field"><span>Tipo</span><select value={field.kind} onChange={(event) => {
          const kind = event.target.value;
          if (isFieldKind(kind)) dispatch({ type: 'kind', id: field.id, kind, optionId: crypto.randomUUID() });
        }}>{FIELD_KINDS.map((kind) => <option key={kind} value={kind}>{KIND_LABELS[kind]}</option>)}</select></label>
        <label className="public-form__check"><input type="checkbox" checked={field.required}
          onChange={(event) => dispatch({ type: 'required', id: field.id, value: event.target.checked })} /> Obrigatório</label>
      </div>
      {field.options && <div className="form-builder__options">
        {field.options.map((option, position, options) => <div className="form-builder__option" key={option.id}>
          <label className="field"><span>Opção {position + 1}</span><input maxLength={120} required value={option.label}
            onChange={(event) => dispatch({ type: 'optionLabel', fieldId: field.id, id: option.id, value: event.target.value })} /></label>
          <div className="form-builder__option-actions">
            <button type="button" className="icon-button" aria-label={`Subir opção ${position + 1} de ${label}`} disabled={position === 0}
              onClick={() => dispatch({ type: 'moveOption', fieldId: field.id, id: option.id, delta: -1 })}><ArrowUp size={15} /></button>
            <button type="button" className="icon-button" aria-label={`Descer opção ${position + 1} de ${label}`} disabled={position === options.length - 1}
              onClick={() => dispatch({ type: 'moveOption', fieldId: field.id, id: option.id, delta: 1 })}><ArrowDown size={15} /></button>
            <button type="button" className="icon-button" aria-label={`Remover opção ${position + 1} de ${label}`} disabled={options.length === 1}
              onClick={() => dispatch({ type: 'removeOption', fieldId: field.id, id: option.id })}><Trash2 size={15} /></button>
          </div>
        </div>)}
        <button type="button" className="button button--secondary" disabled={field.options.length >= MAX_OPTIONS}
          onClick={() => dispatch({ type: 'addOption', fieldId: field.id, id: crypto.randomUUID() })}>Adicionar opção</button>
      </div>}
      <div className="form-builder__field-actions">
        <button type="button" className="button button--secondary" aria-label={`Subir campo ${label}`} disabled={index === FIXED_FIELD_COUNT}
          onClick={() => dispatch({ type: 'move', id: field.id, delta: -1 })}><ArrowUp size={15} /> Subir</button>
        <button type="button" className="button button--secondary" aria-label={`Descer campo ${label}`} disabled={index === total - 1}
          onClick={() => dispatch({ type: 'move', id: field.id, delta: 1 })}><ArrowDown size={15} /> Descer</button>
        <button type="button" className="button button--secondary form-builder__remove" aria-label={`Remover campo ${label}`}
          onClick={() => dispatch({ type: 'remove', id: field.id })}><Trash2 size={15} /> Remover</button>
      </div>
    </>}
  </fieldset>;
});
