/** Formatação dos dados de contato exibidos no PDF da proposta. Valor fora do padrão sai como foi gravado. */

type AddressParts = { street: string | null; number: string | null; complement: string | null; district: string | null;
  cityName: string | null; stateCode: string | null; postalCode: string | null };

const clean = (value: string | null | undefined) => value?.trim() || null;

/** "Rua X, 123, Sala 4 · Bairro · Cidade/UF · CEP 00000-000", só com as partes preenchidas; nada preenchido devolve null. */
export function formatAddress(a: AddressParts): string | null {
  const street = [clean(a.street), clean(a.number), clean(a.complement)].filter(Boolean).join(', ');
  const city = [clean(a.cityName), clean(a.stateCode)].filter(Boolean).join('/');
  const zip = clean(a.postalCode);
  const parts = [street, clean(a.district), city, zip ? `CEP ${/^\d{8}$/.test(zip) ? `${zip.slice(0, 5)}-${zip.slice(5)}` : zip}` : null].filter(Boolean);
  return parts.length ? parts.join(' · ') : null;
}

/** (11) 98888-7777, (11) 3333-4444; com o 55 na frente também. */
export function formatPhone(value: string | null | undefined): string | null {
  const raw = clean(value);
  if (!raw) return null;
  let digits = raw.replace(/\D/g, '');
  if ((digits.length === 12 || digits.length === 13) && digits.startsWith('55')) digits = digits.slice(2);
  if (digits.length === 11) return `(${digits.slice(0, 2)}) ${digits.slice(2, 7)}-${digits.slice(7)}`;
  if (digits.length === 10) return `(${digits.slice(0, 2)}) ${digits.slice(2, 6)}-${digits.slice(6)}`;
  return raw;
}

/** CPF 000.000.000-00 ou CNPJ (inclusive alfanumérico) 00.000.000/0000-00. */
export function formatTaxId(value: string | null | undefined): string | null {
  const raw = clean(value);
  if (!raw) return null;
  const compact = raw.replace(/\W/g, '');
  if (/^\d{11}$/.test(compact)) return compact.replace(/(\d{3})(\d{3})(\d{3})(\d{2})/, '$1.$2.$3-$4');
  if (/^[A-Z0-9]{12}\d{2}$/i.test(compact)) return compact.replace(/(.{2})(.{3})(.{3})(.{4})(.{2})/, '$1.$2.$3/$4-$5');
  return raw;
}

export const taxIdLabel = (value: string | null | undefined) => (value?.replace(/\W/g, '').length === 11 ? 'CPF' : 'CNPJ');
