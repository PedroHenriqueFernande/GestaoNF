// Checagem de travessão nas avaliações ao vivo (Spec Nero sem travessão, seção 7).
const DASH = /[–—]/;

function textValues(value: unknown, out: string[]) {
  if (typeof value === 'string') { out.push(value); return; }
  if (Array.isArray(value)) { for (const item of value) textValues(item, out); return; }
  if (value && typeof value === 'object') for (const item of Object.values(value)) textValues(item, out);
}

/** Saídas de ferramenta (`function_call_output`) presentes na entrada de uma chamada ao modelo. */
export function toolOutputsOf(input: unknown[]): string[] {
  return input.flatMap((item) => {
    const entry = item as { type?: unknown; output?: unknown } | null;
    return entry?.type === 'function_call_output' && typeof entry.output === 'string' ? [entry.output] : [];
  });
}

/** `true` se o texto tem — ou – fora dos valores que vieram das ferramentas do turno (dados não contam). */
export function dashOutsideToolData(text: string, toolOutputs: string[]): boolean {
  const values: string[] = [];
  for (const output of toolOutputs) {
    try { textValues(JSON.parse(output), values); } catch { values.push(output); }
  }
  const protectedValues = [...new Set(values.filter((value) => DASH.test(value)))].sort((a, b) => b.length - a.length);
  let rest = text;
  for (const value of protectedValues) rest = rest.split(value).join(' ');
  return DASH.test(rest);
}
