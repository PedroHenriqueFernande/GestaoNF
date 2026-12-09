import type { FieldValues, Path, UseFormSetError } from 'react-hook-form';
import { ApiError } from '../../api/client';

/** Issues de validação do servidor (`errors[].path`) que pertencem a algum dos campos do formulário. */
export function serverIssuesFor<T extends FieldValues>(error: unknown, fields: readonly Path<T>[]) {
  if (!(error instanceof ApiError)) return [];
  return error.issues.flatMap((issue) => {
    const field = fields.find((name) => name === issue.path);
    return field ? [{ field, message: issue.message }] : [];
  });
}

/** Leva cada issue ao seu campo; o primeiro recebe o foco. Devolve true se alguma foi aplicada (sem alerta geral). */
export function applyServerIssues<T extends FieldValues>(error: unknown, setError: UseFormSetError<T>, fields: readonly Path<T>[]): boolean {
  const issues = serverIssuesFor(error, fields);
  issues.forEach(({ field, message }, index) => setError(field, { message }, { shouldFocus: index === 0 }));
  return issues.length > 0;
}
