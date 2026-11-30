'use server';

import { createClient } from '@/lib/supabase/server';
import { requireActionAuth } from '@/lib/auth/action-guard';
import { reportDeps } from '../report-deps';
import { fetchPersonnelLetters } from '../report-queries';

export async function getWarningsReport(filters: {
  startDate: string;
  endDate: string;
  companyId?: string;
  type?: string;
}) {
  const auth = await requireActionAuth({ permission: 'viewReports' });
  if (!auth.ok) return { data: [], error: auth.error };

  try {
    const supabase = await createClient();
    // rls-migrated: personnel_letters + proyección operacional de personal vía report-queries
    const data = await fetchPersonnelLetters(supabase, reportDeps, filters);
    return { data, error: null };
  } catch (err: any) {
    return { data: [], error: err?.message || 'Error al consultar cartas de personal' };
  }
}
