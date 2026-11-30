import { createClient } from '@/lib/supabase/server';
import { notFound } from 'next/navigation';
import { PersonnelForm } from '@/components/personnel/personnel-form';
import { getUserRole } from '@/app/role-actions';
import { hasFullPersonnelAccess } from '../../personnel-operational';

export default async function EditPersonnelPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const role = await getUserRole();
  if (!hasFullPersonnelAccess(role)) notFound();
  const supabase = await createClient();

  const [{ data: person, error }, { data: companies }, { data: positions }, { data: shifts }, { data: areas }] = await Promise.all([
    // rls-migrated: solo ADMIN/HR acceden a edición de ficha completa
    supabase.from('personnel').select('*, documents(*)').eq('id', id).single(),
    // rls-migrated
    supabase.from('companies').select('id, name').order('name'),
    // rls-migrated
    supabase.from('positions').select('id, name, area:areas(name)').order('name'),
    // rls-migrated
    supabase.from('shifts').select('id, name, start_time, end_time').order('name'),
    // rls-migrated
    supabase.from('areas').select('id, name').order('name'),
  ]);

  if (error || !person) notFound();

  // Retrieve document definitions to match TICA/PCP names
  // rls-migrated
  const { data: allDefs } = await supabase.from('document_definitions').select('id, name').eq('is_active', true);
  const defs = allDefs || [];
  
  const documents = (person.documents as any[]) || [];
  const ticaDoc = documents.find((d: any) =>
    (d.definition_id && defs.find(def => def.id === d.definition_id)?.name.toLowerCase().includes('tica')) ||
    (d.type || '').toLowerCase().includes('tica')
  );
  const pcpDoc = documents.find((d: any) =>
    (d.definition_id && defs.find(def => def.id === d.definition_id)?.name.toLowerCase().includes('pcp')) ||
    (d.type || '').toLowerCase().includes('pcp')
  );

  const hasTica = !!ticaDoc && !!ticaDoc.file_url;
  const hasPcp = !!pcpDoc && !!pcpDoc.file_url;
  const ticaNumber = ticaDoc?.number || '';
  const pcpNumber = pcpDoc?.number || '';
  const ticaExpiry = ticaDoc?.expiration_date || '';
  const pcpExpiry = pcpDoc?.expiration_date || '';
  const ticaUrl = ticaDoc?.file_url || '';
  const pcpUrl = pcpDoc?.file_url || '';

  return (
    <div className="space-y-6">
      <div>
        <a href={`/personnel/${id}`} className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-orange-600 transition-colors mb-2">
          <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 12H5M12 19l-7-7 7-7" /></svg>
          Volver al perfil
        </a>
        <h1 className="text-2xl font-bold tracking-tight">
          Editar: {person.first_name} {person.last_name_father}
        </h1>
        <p className="text-muted-foreground text-sm mt-1">
          Modifica la información del trabajador
        </p>
      </div>
      <PersonnelForm
        key={person.id}
        personnel={JSON.parse(JSON.stringify(person))}
        companies={JSON.parse(JSON.stringify(companies || []))}
        positions={JSON.parse(JSON.stringify(positions || []))}
        shifts={JSON.parse(JSON.stringify(shifts || []))}
        areas={JSON.parse(JSON.stringify(areas || []))}
        hasTica={hasTica}
        hasPcp={hasPcp}
        ticaNumber={ticaNumber}
        pcpNumber={pcpNumber}
        ticaExpiry={ticaExpiry}
        pcpExpiry={pcpExpiry}
        ticaUrl={ticaUrl}
        pcpUrl={pcpUrl}
      />
    </div>
  );
}
