'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { AlertTriangle } from 'lucide-react';
import { useUser } from '@/hooks/use-user';
import { createClient } from '@/lib/supabase/client';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';

export function CriticalAlertsLoginModal() {
  const { role, user } = useUser();
  const [open, setOpen] = useState(false);
  const [count, setCount] = useState(0);

  useEffect(() => {
    if (!user || (role !== 'ADMIN' && role !== 'HR')) return;
    const storageKey = `hrm_critical_alert_ack_${user.id}`;
    if (typeof window !== 'undefined' && sessionStorage.getItem(storageKey)) return;

    let active = true;
    const supabase = createClient();
    supabase
      .from('disciplinary_labor_alerts')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'open')
      .eq('severity', 'critical')
      .then(({ count: c }) => {
        if (active && (c || 0) > 0) {
          setCount(c || 0);
          setOpen(true);
        }
      });

    return () => {
      active = false;
    };
  }, [user, role]);

  const handleDismiss = () => {
    if (user && typeof window !== 'undefined') {
      sessionStorage.setItem(`hrm_critical_alert_ack_${user.id}`, '1');
    }
    setOpen(false);
  };

  if (!open || count <= 0) return null;

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) handleDismiss(); }}>
      <DialogContent className="max-w-md border-rose-300">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-rose-700">
            <AlertTriangle className="h-5 w-5 text-rose-600 shrink-0" />
            Alerta Laboral Crítica Pendiente ({count})
          </DialogTitle>
          <DialogDescription>
            Existen <strong>{count}</strong> posible{count !== 1 ? 's' : ''} causal{count !== 1 ? 'es' : ''} crítica{count !== 1 ? 's' : ''} (Art. 160 N.º 3 CT) pendiente{count !== 1 ? 's' : ''} de evaluación humana en Gestión Disciplinaria y Reconocimientos. Cerrar esta ventana no resuelve el caso.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter className="gap-2">
          <Button type="button" variant="outline" onClick={handleDismiss}>
            Cerrar aviso
          </Button>
          <Link href="/disciplinary" onClick={handleDismiss}>
            <Button type="button" className="bg-rose-600 hover:bg-rose-700 text-white">
              Evaluar en Gestión Disciplinaria →
            </Button>
          </Link>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
