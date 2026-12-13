import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../api/client';
import { readOnlyIds } from './billing-notices';

/** Ids das empresas só em leitura (RN-24), para esmaecer as linhas das listas consolidadas. Reaproveita a query `['companies']`. */
export function useReadOnlyCompanyIds(): ReadonlySet<string> {
  const companies = useQuery({ queryKey: ['companies'], queryFn: api.companies });
  return useMemo(() => readOnlyIds(companies.data), [companies.data]);
}
