import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api, ApiError, type Service, type ServiceInput } from '../../api/client';
import { usePermissions } from '../permissions/usePermissions';
import { ServiceForm, type ServiceMunicipalCode } from './ServiceForm';

export function ServiceCreateModal({ companyId, onClose, onCreated }: {
  companyId: string;
  onClose: () => void;
  onCreated: (service: Service, municipalCodeSaved: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const access = usePermissions(companyId);
  const create = useMutation({
    mutationFn: async ({ input, municipalCode, targetCompanyId }: { input: ServiceInput; municipalCode: ServiceMunicipalCode | null; targetCompanyId: string }) => {
      if (!access.can('services.access') || !access.can('services.create')) throw new ApiError(403, 'Acesso alterado.');
      const service = await api.createService(targetCompanyId, input);
      let municipalCodeSaved = true;
      if (municipalCode?.changed && municipalCode.code) {
        try {
          await api.upsertMunicipalTaxCode(targetCompanyId, service.id, municipalCode.municipalityIbgeCode, municipalCode.code);
        } catch {
          municipalCodeSaved = false;
        }
      }
      return { service, municipalCodeSaved };
    },
    onSuccess: ({ service, municipalCodeSaved }, { targetCompanyId }) => {
      void queryClient.invalidateQueries({ queryKey: ['crm-services', targetCompanyId] });
      void queryClient.invalidateQueries({ queryKey: ['services'] });
      onCreated(service, municipalCodeSaved);
    },
  });

  return <ServiceForm
    companyId={companyId}
    canEditPrice={access.can('services.edit_price')}
    onClose={() => { if (!create.isPending) onClose(); }}
    onSave={async (input, municipalCode) => { await create.mutateAsync({ input, municipalCode, targetCompanyId: companyId }); }}
    saving={create.isPending}
    saveError={create.error}
  />;
}
