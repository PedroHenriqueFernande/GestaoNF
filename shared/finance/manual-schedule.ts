type Field = 'totalAmount' | 'installmentCount' | 'firstDueOn';
type Item = { number: number; amount: string; dueOn: string };
type Result = { ok: true; items: Item[] } | { ok: false; field: Field; message: string };

function daysInMonth(year: number, month: number): number {
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
}

export function buildManualSchedule(totalAmount: string, installmentCount: number, firstDueOn: string): Result {
  const fail = (field: Field, message: string): Result => ({ ok: false, field, message });
  if (!/^(?:0|[1-9]\d{0,12})\.\d{2}$/.test(totalAmount)) {
    return fail('totalAmount', 'Informe um valor em reais com até duas casas decimais.');
  }
  if (!Number.isInteger(installmentCount) || installmentCount < 1 || installmentCount > 100) {
    return fail('installmentCount', 'Informe de 1 a 100 parcelas.');
  }
  const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(firstDueOn);
  if (!date) return fail('firstDueOn', 'Informe um vencimento válido.');
  const [year, month, day] = date.slice(1).map(Number);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
    return fail('firstDueOn', 'Informe um vencimento válido.');
  }
  const cents = BigInt(totalAmount.replace('.', ''));
  const count = BigInt(installmentCount);
  if (cents < count) return fail('totalAmount', 'Cada parcela precisa valer pelo menos R$ 0,01.');
  const base = cents / count;
  const remainder = cents % count;
  const two = (value: number) => String(value).padStart(2, '0');
  const items: Item[] = [];
  for (let index = 0; index < installmentCount; index++) {
    const ordinal = year * 12 + month - 1 + index;
    const dueYear = Math.floor(ordinal / 12);
    if (dueYear > 9999) {
      return fail('firstDueOn', 'A sequência de vencimentos excede o intervalo permitido.');
    }
    const dueMonth = ordinal % 12 + 1;
    const dueDay = Math.min(day, daysInMonth(dueYear, dueMonth));
    const amount = base + (BigInt(index) < remainder ? 1n : 0n);
    items.push({
      number: index + 1,
      amount: `${amount / 100n}.${String(amount % 100n).padStart(2, '0')}`,
      dueOn: `${String(dueYear).padStart(4, '0')}-${two(dueMonth)}-${two(dueDay)}`,
    });
  }
  return { ok: true, items };
}
