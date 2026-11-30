import { createClient } from '@/lib/supabase/server';
import { listOperationalPersonnel } from '@/lib/operational/personnel';
import { ManualAssignmentClient } from '../manual-assignment-client';

export const dynamic = 'force-dynamic';

export default async function ManualAssignmentPage() {
  const supabase = await createClient();

  const [
    rawPersonnel,
    { data: shifts },
    { data: areas }
  ] = await Promise.all([
    // rls-migrated: lectura operacional de personal (sin columnas confidenciales)
    listOperationalPersonnel(supabase, { onlyActive: true }),
    supabase.from('shifts').select('id, name, start_time, end_time').order('name'),
    supabase.from('areas').select('id, name, positions(id, name)').order('name')
  ]);

  const personnel = rawPersonnel
    .filter((p) => p.onboarding_status == null || p.onboarding_status === 'approved')
    .sort((a, b) => (a.last_name_father || '').localeCompare(b.last_name_father || ''))
    .map((p) => ({
      id: p.id,
      first_name: p.first_name,
      last_name_father: p.last_name_father,
      rut: p.rut,
    }));

  return <ManualAssignmentClient 
    personnel={personnel || []} 
    shifts={shifts || []} 
    areas={areas || []} 
  />;
}
