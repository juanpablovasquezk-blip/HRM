'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Printer, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

export default function DailyExecutiveClient({
  targetDate,
  reportHtml,
}: {
  targetDate: string;
  reportHtml: string;
}) {
  const router = useRouter();
  const [date, setDate] = useState(targetDate);

  const handleRefresh = (nextDate = date) => {
    router.push(`/reports/daily-executive?date=${encodeURIComponent(nextDate)}`);
    router.refresh();
  };

  return (
    <div className="space-y-4">
      <div className="print:hidden flex flex-wrap items-end justify-between gap-4 border-b pb-4">
        <div>
          <h1 className="text-xl font-bold tracking-tight">Informe Diario Ejecutivo de Gestión Operacional (V4)</h1>
          <p className="text-xs text-muted-foreground">
            Vista completa en pestaña independiente (sin envío automático de correos desde Testing).
          </p>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <div className="space-y-1">
            <Label className="text-xs">Fecha operacional</Label>
            <Input
              type="date"
              value={date}
              onChange={(e) => {
                setDate(e.target.value);
                if (e.target.value) handleRefresh(e.target.value);
              }}
              className="w-44 h-9"
            />
          </div>
          <Button variant="outline" size="sm" onClick={() => handleRefresh(date)}>
            <RefreshCw className="h-4 w-4 mr-1" /> Actualizar
          </Button>
          <Button size="sm" onClick={() => window.print()}>
            <Printer className="h-4 w-4 mr-1" /> Imprimir / Guardar PDF
          </Button>
        </div>
      </div>

      <style jsx global>{`
        @media print {
          aside,
          nav,
          header,
          .print\\:hidden {
            display: none !important;
          }
          body,
          main {
            padding: 0 !important;
            margin: 0 !important;
            width: 100% !important;
            max-width: 100% !important;
            background: #ffffff !important;
          }
        }
      `}</style>
      <div className="bg-white rounded-lg border shadow-sm overflow-hidden print:border-0 print:shadow-none">
        <div dangerouslySetInnerHTML={{ __html: reportHtml }} />
      </div>
    </div>
  );
}
