import { createClient } from '@/lib/supabase/server';
import { listOperationalPersonnel } from '@/lib/operational/personnel';
import { UploadDocumentClient } from './upload-document-client';
import { getDocumentDefinitions } from '@/app/(dashboard)/settings/documents/actions';

export const dynamic = 'force-dynamic';

export default async function DocumentUploadPage() {
  const supabase = await createClient();
  
  // rls-migrated: directorio operacional (activos con onboarding aprobado/nulo), ordenado por nombre
  const [directory, definitions] = await Promise.all([
    listOperationalPersonnel(supabase, { onlyActive: true }),
    getDocumentDefinitions(),
  ]);
  const personnel = directory
    .filter((p) => p.onboarding_status == null || p.onboarding_status === 'approved')
    .map((p) => ({ id: p.id, first_name: p.first_name, last_name_father: p.last_name_father, last_name_mother: p.last_name_mother ?? '', main_position: p.main_position, secondary_positions: p.secondary_positions ?? [], rut: p.rut }))
    .sort((a, b) => a.first_name.localeCompare(b.first_name));

  const anchorDefIds = (definitions || [])
    .map((d) => d.depends_on_definition_id)
    .filter(Boolean) as string[];

  const personnelIds = (personnel || []).map((p) => p.id);

  const { data: documents } =
    personnelIds.length > 0 && anchorDefIds.length > 0
      ? await supabase
          .from('documents')
          .select('personnel_id, definition_id, expiration_date')
          .in('personnel_id', personnelIds)
          .in('definition_id', anchorDefIds)
      : { data: [] };

  return (
    <UploadDocumentClient
      personnelList={personnel || []}
      documentDefinitions={definitions}
      existingDocuments={documents || []}
    />
  );
}
