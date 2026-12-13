/**
 * Validação de CNPJ só para UX do formulário de contratação.
 * `isValidCnpj` é cópia literal de backend/src/customers/tax-id.ts (linhas 12-25): o servidor continua sendo a verdade (INVALID_TAX_ID).
 */
export function isValidCnpj(value: string): boolean {
  if (!/^[A-Z0-9]{12}\d{2}$/.test(value) || /^(\d)\1{13}$/.test(value)) return false;
  const digit = (length: number) => {
    let weight = 2;
    let sum = 0;
    for (let index = length - 1; index >= 0; index--) {
      sum += (value.charCodeAt(index) - 48) * weight;
      weight = weight === 9 ? 2 : weight + 1;
    }
    const remainder = sum % 11;
    return remainder < 2 ? 0 : 11 - remainder;
  };
  return digit(12) === Number(value[12]) && digit(13) === Number(value[13]);
}

export const normalizeTaxId = (v: string) => v.toUpperCase().replace(/[^A-Z0-9]/g, '');
