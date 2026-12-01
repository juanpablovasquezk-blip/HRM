import { redirect } from 'next/navigation';
import { getUserRole } from '@/app/role-actions';
import { getGeoVictoriaAdminDashboard } from './actions';
import GeoVictoriaAdminClient from './geovictoria-admin-client';

export const dynamic = 'force-dynamic';

export default async function GeoVictoriaSettingsPage() {
  const role = await getUserRole();
  if (role !== 'ADMIN') {
    redirect('/settings');
  }

  const initial = await getGeoVictoriaAdminDashboard();
  if (!initial.success) {
    return (
      <div className="p-6 text-sm text-red-600 bg-red-50 rounded-xl border border-red-200">
        No se pudo cargar el panel de GeoVictoria: {initial.error}
      </div>
    );
  }

  return <GeoVictoriaAdminClient initialData={initial} />;
}
