import { createClient } from '@/lib/supabase/server';
import { listOperationalPersonnel } from '@/lib/operational/personnel';
import { LeaveForm } from '../leave-form-client';
import { ArrowLeft } from 'lucide-react';
import Link from 'next/link';
import { Button } from '@/components/ui/button';

export const dynamic = 'force-dynamic';

export default async function LeaveRequestPage() {
  const supabase = await createClient();

  // rls-migrated: directorio operacional (activos, onboarding aprobado/nulo), ordenado por apellido paterno
  const personnel = (await listOperationalPersonnel(supabase, { onlyActive: true }))
    .filter((p) => p.onboarding_status == null || p.onboarding_status === 'approved')
    .map((p) => ({ id: p.id, first_name: p.first_name, last_name_father: p.last_name_father, rut: p.rut }))
    .sort((a, b) => a.last_name_father.localeCompare(b.last_name_father));

  return (
    <div className="space-y-6 max-w-3xl">
      <div className="flex items-center gap-4">
        <Link href="/leaves">
          <Button variant="ghost" size="icon" className="rounded-xl">
            <ArrowLeft className="h-4 w-4" />
          </Button>
        </Link>
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Ingresar Licencia o Vacaciones</h1>
          <p className="text-muted-foreground text-sm mt-1">
            Registra una ausencia médica o feriado legal para el personal
          </p>
        </div>
      </div>

      <LeaveForm personnel={personnel || []} />
    </div>
  );
}
