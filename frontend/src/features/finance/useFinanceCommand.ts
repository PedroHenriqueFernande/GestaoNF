import { useRef, useState } from 'react';
import { ApiError } from '../../api/client';

type Intent<Input> = { input: Input; key: string; signature: string };
type CommandState = { pending: boolean; uncertain: boolean; error: Error | null };

/** Uma falha de transporte mantém a mesma intenção até o servidor confirmar seu resultado. */
export function useFinanceCommand<Input, Result>(
  send: (input: Input, key: string) => Promise<Result>,
  onSuccess: (result: Result, input: Input) => void,
) {
  const inFlight = useRef(false);
  const intent = useRef<Intent<Input> | null>(null);
  const unresolved = useRef(false);
  const [state, setState] = useState<CommandState>({ pending: false, uncertain: false, error: null });

  async function submit(input?: Input) {
    if (inFlight.current) return;
    const signature = input === undefined ? undefined : JSON.stringify(input);
    if (!unresolved.current && signature !== undefined && input !== undefined && intent.current?.signature !== signature) {
      intent.current = { input, signature, key: crypto.randomUUID() };
    }
    const current = intent.current;
    if (!current || (input === undefined && !unresolved.current)) return;
    inFlight.current = true;
    setState({ pending: true, uncertain: unresolved.current, error: null });
    try {
      const result = await send(current.input, current.key);
      intent.current = null;
      unresolved.current = false;
      setState({ pending: false, uncertain: false, error: null });
      onSuccess(result, current.input);
    } catch (cause) {
      const uncertain = !(cause instanceof ApiError) || cause.status === 0 || cause.status >= 500
        || (unresolved.current && (cause.status === 401 || cause.status === 403));
      unresolved.current = uncertain;
      const error = cause instanceof Error ? cause : new Error('Não foi possível concluir a operação.');
      setState({ pending: false, uncertain, error });
    } finally {
      inFlight.current = false;
    }
  }

  return { ...state, submit, clearError: () => setState((current) => current.error && !current.uncertain ? { ...current, error: null } : current) };
}
