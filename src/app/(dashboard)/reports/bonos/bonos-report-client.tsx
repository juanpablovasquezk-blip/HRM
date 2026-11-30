'use client';

import { useState, useEffect, useTransition, useRef } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import { Input } from '@/components/ui/input';
import {
  format,
  parseISO,
  startOfMonth,
  endOfMonth,
} from 'date-fns';
import { es } from 'date-fns/locale';
import { Printer, Search, Loader2, Check, DollarSign, Calendar, Landmark, AlertCircle, RefreshCw, Download, Plus, Pencil, Trash2, Gift, X, Copy, FileText, CheckCheck } from 'lucide-react';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';
import * as XLSX from 'xlsx';
import {
  getBonosReportData,
  updateShiftPaidMonth,
  updateTransportPaidMonth,
  updateSpecialBonusPaidMonth,
  createSpecialBonus,
  updateSpecialBonus,
  deleteSpecialBonus,
  bulkUpdatePaidMonth,
  searchPersonnel
} from './actions';

interface BonosReportClientProps {
  companies: any[];
  initialFrom: string;
  initialTo: string;
  initialCompanyId?: string;
}

export function BonosReportClient({
  companies,
  initialFrom,
  initialTo,
  initialCompanyId = ''
}: BonosReportClientProps) {
  const [from, setFrom] = useState(initialFrom);
  const [to, setTo] = useState(initialTo);
  const [companyId, setCompanyId] = useState(initialCompanyId);
  const [paymentStatus, setPaymentStatus] = useState<string>('todos');
  const [searchQuery, setSearchQuery] = useState('');
  
  const [shifts, setShifts] = useState<any[]>([]);
  const [transports, setTransports] = useState<any[]>([]);
  const [specialBonuses, setSpecialBonuses] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [reportView, setReportView] = useState<'detailed' | 'summary'>('detailed');
  const [isPending, startTransition] = useTransition();

  // Local state for tracking saving status per row
  const [savingRows, setSavingRows] = useState<Record<string, boolean>>({});
  
  // Local state for bulk month input per personnel ID
  const [bulkMonths, setBulkMonths] = useState<Record<string, string>>({});

  // Local state for selected items per personnel ID
  const [selectedShifts, setSelectedShifts] = useState<Record<string, string[]>>({});
  const [selectedTransports, setSelectedTransports] = useState<Record<string, string[]>>({});
  const [selectedBonuses, setSelectedBonuses] = useState<Record<string, string[]>>({});

  // Special bonus modal state
  const [showBonusModal, setShowBonusModal] = useState(false);
  const [editingBonus, setEditingBonus] = useState<any>(null);
  const [bonusForm, setBonusForm] = useState({ personnel_id: '', date: '', reason: '', amount: '' });
  const [personnelSearch, setPersonnelSearch] = useState('');
  const [personnelResults, setPersonnelResults] = useState<any[]>([]);
  const [selectedPersonnel, setSelectedPersonnel] = useState<any>(null);
  const [searchingPersonnel, setSearchingPersonnel] = useState(false);
  const [savingBonus, setSavingBonus] = useState(false);
  const searchTimeoutRef = useRef<NodeJS.Timeout | null>(null);

  const fetchData = async (currentFrom: string, currentTo: string, currentCompanyId: string) => {
    setLoading(true);
    try {
      const res = await getBonosReportData({
        from: currentFrom,
        to: currentTo,
        companyId: currentCompanyId || undefined
      });

      if ('error' in res) {
        toast.error(`Error al cargar datos: ${res.error}`);
      } else {
        setShifts(res.shifts || []);
        setTransports(res.transports || []);
        setSpecialBonuses(res.specialBonuses || []);
        // Reset selections on new search
        setSelectedShifts({});
        setSelectedTransports({});
        setSelectedBonuses({});
      }
    } catch (error: any) {
      toast.error(`Error inesperado: ${error.message}`);
    } finally {
      setLoading(false);
    }
  };

  // Fetch initial data
  useEffect(() => {
    fetchData(from, to, companyId);
  }, []);

  const handleSearch = () => {
    startTransition(async () => {
      await fetchData(from, to, companyId);
      toast.success('Reporte actualizado.');
    });
  };

  const handleUpdateShiftPaidMonth = async (shiftId: string, value: string) => {
    setSavingRows(prev => ({ ...prev, [shiftId]: true }));
    try {
      const res = await updateShiftPaidMonth(shiftId, value || null);
      if (res.success) {
        setShifts(prev =>
          prev.map(s => (s.id === shiftId ? { ...s, paid_month: value || null } : s))
        );
        toast.success('Mes de pago actualizado.');
      } else {
        toast.error(`Error al guardar: ${res.error}`);
      }
    } catch (err: any) {
      toast.error(`Error: ${err.message}`);
    } finally {
      setSavingRows(prev => ({ ...prev, [shiftId]: false }));
    }
  };

  const handleUpdateTransportPaidMonth = async (transportId: string, value: string) => {
    setSavingRows(prev => ({ ...prev, [transportId]: true }));
    try {
      const res = await updateTransportPaidMonth(transportId, value || null);
      if (res.success) {
        setTransports(prev =>
          prev.map(t => (t.id === transportId ? { ...t, paid_month: value || null } : t))
        );
        toast.success('Mes de pago actualizado.');
      } else {
        toast.error(`Error al guardar: ${res.error}`);
      }
    } catch (err: any) {
      toast.error(`Error: ${err.message}`);
    } finally {
      setSavingRows(prev => ({ ...prev, [transportId]: false }));
    }
  };

  const toggleShiftSelection = (personnelId: string, shiftId: string) => {
    setSelectedShifts(prev => {
      const current = prev[personnelId] || [];
      const updated = current.includes(shiftId)
        ? current.filter(id => id !== shiftId)
        : [...current, shiftId];
      return { ...prev, [personnelId]: updated };
    });
  };

  const toggleTransportSelection = (personnelId: string, transportId: string) => {
    setSelectedTransports(prev => {
      const current = prev[personnelId] || [];
      const updated = current.includes(transportId)
        ? current.filter(id => id !== transportId)
        : [...current, transportId];
      return { ...prev, [personnelId]: updated };
    });
  };

  const toggleAllShifts = (personnelId: string, personShifts: any[]) => {
    const allIds = personShifts.map(s => s.id);
    setSelectedShifts(prev => {
      const current = prev[personnelId] || [];
      const areAllSelected = allIds.length > 0 && allIds.every(id => current.includes(id));
      const updated = areAllSelected ? [] : allIds;
      return { ...prev, [personnelId]: updated };
    });
  };

  const toggleAllTransports = (personnelId: string, personTransports: any[]) => {
    const allIds = personTransports.map(t => t.id);
    setSelectedTransports(prev => {
      const current = prev[personnelId] || [];
      const areAllSelected = allIds.length > 0 && allIds.every(id => current.includes(id));
      const updated = areAllSelected ? [] : allIds;
      return { ...prev, [personnelId]: updated };
    });
  };

  const handleBulkUpdate = async (personnelId: string) => {
    const month = bulkMonths[personnelId];
    if (!month) {
      toast.error('Por favor, selecciona un mes para aplicar.');
      return;
    }

    const shiftIds = selectedShifts[personnelId] || [];
    const transportIds = selectedTransports[personnelId] || [];
    const bonusIds = selectedBonuses[personnelId] || [];

    if (shiftIds.length === 0 && transportIds.length === 0 && bonusIds.length === 0) {
      toast.error('No has seleccionado ningún registro para actualizar.');
      return;
    }

    setSavingRows(prev => {
      const next = { ...prev };
      shiftIds.forEach(id => { next[id] = true; });
      transportIds.forEach(id => { next[id] = true; });
      bonusIds.forEach(id => { next[id] = true; });
      return next;
    });

    try {
      const res = await bulkUpdatePaidMonth(shiftIds, transportIds, bonusIds, month);
      if (res.success) {
        setShifts(prev =>
          prev.map(s => (shiftIds.includes(s.id) ? { ...s, paid_month: month } : s))
        );
        setTransports(prev =>
          prev.map(t => (transportIds.includes(t.id) ? { ...t, paid_month: month } : t))
        );
        setSpecialBonuses(prev =>
          prev.map(b => (bonusIds.includes(b.id) ? { ...b, paid_month: month } : b))
        );
        
        // Clear selection after update
        setSelectedShifts(prev => ({ ...prev, [personnelId]: [] }));
        setSelectedTransports(prev => ({ ...prev, [personnelId]: [] }));
        setSelectedBonuses(prev => ({ ...prev, [personnelId]: [] }));
        
        toast.success(`Se aplicó el mes de pago "${month}" a los registros seleccionados.`);
      } else {
        toast.error(`Error al guardar en lote: ${res.error}`);
      }
    } catch (err: any) {
      toast.error(`Error: ${err.message}`);
    } finally {
      setSavingRows(prev => {
        const next = { ...prev };
        shiftIds.forEach(id => { next[id] = false; });
        transportIds.forEach(id => { next[id] = false; });
        bonusIds.forEach(id => { next[id] = false; });
        return next;
      });
    }
  };

  // --- Special Bonus Handlers ---

  const toggleBonusSelection = (personnelId: string, bonusId: string) => {
    setSelectedBonuses(prev => {
      const current = prev[personnelId] || [];
      const updated = current.includes(bonusId)
        ? current.filter(id => id !== bonusId)
        : [...current, bonusId];
      return { ...prev, [personnelId]: updated };
    });
  };

  const toggleAllBonuses = (personnelId: string, personBonuses: any[]) => {
    const allIds = personBonuses.map(b => b.id);
    setSelectedBonuses(prev => {
      const current = prev[personnelId] || [];
      const areAllSelected = allIds.length > 0 && allIds.every(id => current.includes(id));
      const updated = areAllSelected ? [] : allIds;
      return { ...prev, [personnelId]: updated };
    });
  };

  const handleUpdateSpecialBonusPaidMonth = async (bonusId: string, value: string) => {
    setSavingRows(prev => ({ ...prev, [bonusId]: true }));
    try {
      const res = await updateSpecialBonusPaidMonth(bonusId, value || null);
      if (res.success) {
        setSpecialBonuses(prev =>
          prev.map(b => (b.id === bonusId ? { ...b, paid_month: value || null } : b))
        );
        toast.success('Mes de pago actualizado.');
      } else {
        toast.error(`Error al guardar: ${res.error}`);
      }
    } catch (err: any) {
      toast.error(`Error: ${err.message}`);
    } finally {
      setSavingRows(prev => ({ ...prev, [bonusId]: false }));
    }
  };

  const handleSearchPersonnel = (query: string) => {
    setPersonnelSearch(query);
    if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current);
    if (query.length < 2) {
      setPersonnelResults([]);
      return;
    }
    setSearchingPersonnel(true);
    searchTimeoutRef.current = setTimeout(async () => {
      const res = await searchPersonnel(query);
      if (res.data) setPersonnelResults(res.data);
      setSearchingPersonnel(false);
    }, 300);
  };

  const openBonusModal = (bonus?: any) => {
    if (bonus) {
      setEditingBonus(bonus);
      setBonusForm({
        personnel_id: bonus.personnel_id,
        date: bonus.date,
        reason: bonus.reason,
        amount: String(bonus.amount)
      });
      setSelectedPersonnel(bonus.personnel);
      setPersonnelSearch(`${bonus.personnel?.first_name} ${bonus.personnel?.last_name_father} ${bonus.personnel?.last_name_mother || ''}`);
    } else {
      setEditingBonus(null);
      setBonusForm({ personnel_id: '', date: format(new Date(), 'yyyy-MM-dd'), reason: '', amount: '' });
      setSelectedPersonnel(null);
      setPersonnelSearch('');
    }
    setPersonnelResults([]);
    setShowBonusModal(true);
  };

  const closeBonusModal = () => {
    setShowBonusModal(false);
    setEditingBonus(null);
    setBonusForm({ personnel_id: '', date: '', reason: '', amount: '' });
    setSelectedPersonnel(null);
    setPersonnelSearch('');
    setPersonnelResults([]);
  };

  const handleSaveBonus = async () => {
    if (!bonusForm.personnel_id || !bonusForm.date || !bonusForm.reason.trim() || !bonusForm.amount) {
      toast.error('Todos los campos son obligatorios.');
      return;
    }
    const amountNum = parseInt(bonusForm.amount, 10);
    if (isNaN(amountNum) || amountNum <= 0) {
      toast.error('El monto debe ser un número positivo.');
      return;
    }

    setSavingBonus(true);
    try {
      if (editingBonus) {
        const res = await updateSpecialBonus(editingBonus.id, {
          date: bonusForm.date,
          reason: bonusForm.reason.trim(),
          amount: amountNum
        });
        if (res.success) {
          setSpecialBonuses(prev =>
            prev.map(b => b.id === editingBonus.id
              ? { ...b, date: bonusForm.date, reason: bonusForm.reason.trim(), amount: amountNum }
              : b
            )
          );
          toast.success('Bono especial actualizado.');
          closeBonusModal();
        } else {
          toast.error(res.error || 'Error al actualizar.');
        }
      } else {
        const res = await createSpecialBonus({
          personnel_id: bonusForm.personnel_id,
          date: bonusForm.date,
          reason: bonusForm.reason.trim(),
          amount: amountNum
        });
        if (res.success) {
          toast.success('Bono especial creado.');
          closeBonusModal();
          await fetchData(from, to, companyId);
        } else {
          toast.error(res.error || 'Error al crear.');
        }
      }
    } catch (err: any) {
      toast.error(`Error: ${err.message}`);
    } finally {
      setSavingBonus(false);
    }
  };

  const handleDeleteBonus = async (bonusId: string) => {
    if (!confirm('¿Estás seguro de eliminar este bono especial?')) return;
    setSavingRows(prev => ({ ...prev, [bonusId]: true }));
    try {
      const res = await deleteSpecialBonus(bonusId);
      if (res.success) {
        setSpecialBonuses(prev => prev.filter(b => b.id !== bonusId));
        toast.success('Bono especial eliminado.');
      } else {
        toast.error(res.error || 'Error al eliminar.');
      }
    } catch (err: any) {
      toast.error(`Error: ${err.message}`);
    } finally {
      setSavingRows(prev => ({ ...prev, [bonusId]: false }));
    }
  };

  // Helper to format currency
  const formatCurrency = (val: number) => {
    return new Intl.NumberFormat('es-CL', {
      style: 'currency',
      currency: 'CLP',
      minimumFractionDigits: 0
    }).format(val);
  };

  // Helper to format month name for display
  const formatMonthName = (monthStr: string | null | undefined) => {
    if (!monthStr) return 'Pendiente';
    try {
      const date = parseISO(`${monthStr}-01`);
      return format(date, 'MMMM yyyy', { locale: es }).toUpperCase();
    } catch (_) {
      return monthStr;
    }
  };

  // Helper to copy text to clipboard with notification
  const copyToClipboard = async (text: string, successMessage: string) => {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
      } else {
        const textarea = document.createElement('textarea');
        textarea.value = text;
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand('copy');
        document.body.removeChild(textarea);
      }
      toast.success(successMessage);
    } catch (err: any) {
      toast.error('No se pudo copiar: ' + (err.message || 'Error'));
    }
  };

  const handleDownloadExcel = () => {
    try {
      const excelData = groupedList.map(person => {
        const shiftVal = person.shiftsCount * 40000;
        const transportVal = person.transportsCount * 14000;
        const totalVal = shiftVal + transportVal + person.bonusesTotal;

        return {
          'Colaborador': `${person.first_name} ${person.last_name_father} ${person.last_name_mother}`.toUpperCase(),
          'RUT': person.rut,
          'Empresa': person.companyName,
          'Cant. Turnos': person.shiftsCount,
          'Valor Turnos': shiftVal,
          'Cant. Transportes': person.transportsCount,
          'Valor Transportes': transportVal,
          'Cant. Stall': person.stallCount,
          'Valor Stall': person.stallTotal,
          'OTs Stall': person.stallOtString,
          'Cant. Derrame': person.derrameCount,
          'Valor Derrame': person.derrameTotal,
          'OTs Derrame': person.derrameOtString,
          'Cant. Otros Bonos': person.otherBonusesCount,
          'Valor Otros Bonos': person.otherBonusesTotal,
          'Total Líquido': totalVal
        };
      });

      // Add Grand Totals row
      const totalShifts = groupedList.reduce((acc, p) => acc + p.shiftsCount, 0);
      const totalShiftVal = totalShifts * 40000;
      const totalTransports = groupedList.reduce((acc, p) => acc + p.transportsCount, 0);
      const totalTransportVal = totalTransports * 14000;
      const totalStall = groupedList.reduce((acc, p) => acc + p.stallCount, 0);
      const totalStallVal = groupedList.reduce((acc, p) => acc + p.stallTotal, 0);
      const totalDerrame = groupedList.reduce((acc, p) => acc + p.derrameCount, 0);
      const totalDerrameVal = groupedList.reduce((acc, p) => acc + p.derrameTotal, 0);
      const totalOtherBonuses = groupedList.reduce((acc, p) => acc + p.otherBonusesCount, 0);
      const totalOtherBonusesVal = groupedList.reduce((acc, p) => acc + p.otherBonusesTotal, 0);
      const grandTotal = totalShiftVal + totalTransportVal + totalStallVal + totalDerrameVal + totalOtherBonusesVal;

      excelData.push({
        'Colaborador': 'TOTAL GENERAL',
        'RUT': '',
        'Empresa': '',
        'Cant. Turnos': totalShifts,
        'Valor Turnos': totalShiftVal,
        'Cant. Transportes': totalTransports,
        'Valor Transportes': totalTransportVal,
        'Cant. Stall': totalStall,
        'Valor Stall': totalStallVal,
        'OTs Stall': '',
        'Cant. Derrame': totalDerrame,
        'Valor Derrame': totalDerrameVal,
        'OTs Derrame': '',
        'Cant. Otros Bonos': totalOtherBonuses,
        'Valor Otros Bonos': totalOtherBonusesVal,
        'Total Líquido': grandTotal
      });

      const ws = XLSX.utils.json_to_sheet(excelData);
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, 'Liquidación Bonos');

      // Adjust column widths automatically
      const maxColWidths = [
        { wch: 35 }, // Colaborador
        { wch: 15 }, // RUT
        { wch: 20 }, // Empresa
        { wch: 12 }, // Cant. Turnos
        { wch: 15 }, // Valor Turnos
        { wch: 16 }, // Cant. Transportes
        { wch: 18 }, // Valor Transportes
        { wch: 12 }, // Cant. Stall
        { wch: 15 }, // Valor Stall
        { wch: 28 }, // OTs Stall
        { wch: 14 }, // Cant. Derrame
        { wch: 15 }, // Valor Derrame
        { wch: 28 }, // OTs Derrame
        { wch: 16 }, // Cant. Otros Bonos
        { wch: 18 }, // Valor Otros Bonos
        { wch: 18 }  // Total Líquido
      ];
      ws['!cols'] = maxColWidths;

      const fileName = `Reporte_Liquidacion_Bonos_${from}_al_${to}.xlsx`;
      XLSX.writeFile(wb, fileName);
      toast.success('Excel descargado con éxito.');
    } catch (err: any) {
      toast.error(`Error al exportar Excel: ${err.message}`);
    }
  };

  // Helper to group shifts, transports and special bonuses by personnel
  const getGroupedData = () => {
    const grouped: Record<string, {
      id: string;
      first_name: string;
      last_name_father: string;
      last_name_mother: string;
      rut: string;
      companyName: string;
      shifts: any[];
      transports: any[];
      bonuses: any[];
    }> = {};

    const ensureGroup = (p: any) => {
      if (!grouped[p.id]) {
        grouped[p.id] = {
          id: p.id,
          first_name: p.first_name,
          last_name_father: p.last_name_father,
          last_name_mother: p.last_name_mother || '',
          rut: p.rut,
          companyName: p.company?.name || 'Sin Empresa',
          shifts: [],
          transports: [],
          bonuses: []
        };
      }
    };

    shifts.forEach(s => {
      const p = s.personnel;
      if (!p) return;
      ensureGroup(p);
      grouped[p.id].shifts.push(s);
    });

    transports.forEach(t => {
      const p = t.personnel;
      if (!p) return;
      ensureGroup(p);
      grouped[p.id].transports.push(t);
    });

    specialBonuses.forEach(b => {
      const p = b.personnel;
      if (!p) return;
      ensureGroup(p);
      grouped[p.id].bonuses.push(b);
    });

    // Extract unique payment months from database data for filter selection
    const uniqueMonths = new Set<string>();
    shifts.forEach(s => { if (s.paid_month) uniqueMonths.add(s.paid_month); });
    transports.forEach(t => { if (t.paid_month) uniqueMonths.add(t.paid_month); });
    specialBonuses.forEach(b => { if (b.paid_month) uniqueMonths.add(b.paid_month); });
    const sortedUniqueMonths = Array.from(uniqueMonths).sort();

    const filterByPaymentStatus = (item: any) => {
      if (paymentStatus === 'pendientes') return !item.paid_month;
      if (paymentStatus === 'pagados') return !!item.paid_month;
      if (paymentStatus !== 'todos' && paymentStatus !== '') {
        return item.paid_month === paymentStatus;
      }
      return true;
    };

    // Map, Filter, and Sort the grouped data
    const groupedList = Object.values(grouped)
      .map(p => {
        const filteredShifts = p.shifts.filter(filterByPaymentStatus);
        const filteredTransports = p.transports.filter(filterByPaymentStatus);
        const filteredBonuses = p.bonuses.filter(filterByPaymentStatus);

        // Separar Bonos Stall, Bonos Derrame y Otros Bonos (Texto Libre)
        const stallBonuses = filteredBonuses.filter(b => b.code === 'STALL');
        const derrameBonuses = filteredBonuses.filter(b => b.code === 'DERRAME');
        const otherBonuses = filteredBonuses.filter(b => b.code !== 'STALL' && b.code !== 'DERRAME');

        const stallCount = stallBonuses.length;
        const stallTotal = stallBonuses.reduce((acc: number, b: any) => acc + (b.amount || 0), 0);
        const stallOtList = Array.from(new Set(stallBonuses.map(b => b.ot_number).filter(Boolean))) as string[];
        const stallOtString = stallOtList.length > 0 ? `OTs: ${stallOtList.join('; ')}` : 'Sin OTs';

        const derrameCount = derrameBonuses.length;
        const derrameTotal = derrameBonuses.reduce((acc: number, b: any) => acc + (b.amount || 0), 0);
        const derrameOtList = Array.from(new Set(derrameBonuses.map(b => b.ot_number).filter(Boolean))) as string[];
        const derrameOtString = derrameOtList.length > 0 ? `OTs: ${derrameOtList.join('; ')}` : 'Sin OTs';

        const otherBonusesTotal = otherBonuses.reduce((acc: number, b: any) => acc + (b.amount || 0), 0);
        const otherBonusesCount = otherBonuses.length;

        const bonusesTotal = stallTotal + derrameTotal + otherBonusesTotal;

        return {
          ...p,
          shifts: filteredShifts,
          transports: filteredTransports,
          bonuses: filteredBonuses,
          stallBonuses,
          derrameBonuses,
          otherBonuses,
          shiftsCount: filteredShifts.length,
          transportsCount: filteredTransports.length,
          bonusesCount: filteredBonuses.length,
          stallCount,
          stallTotal,
          stallOtList,
          stallOtString,
          derrameCount,
          derrameTotal,
          derrameOtList,
          derrameOtString,
          otherBonusesCount,
          otherBonusesTotal,
          bonusesTotal,
          totalCount: filteredShifts.length + filteredTransports.length + filteredBonuses.length
        };
      })
      .filter(p => p.totalCount > 0)
      .sort((a, b) => a.last_name_father.localeCompare(b.last_name_father));

    // Filter by search query (name or RUT)
    const filteredGroupedList = groupedList.filter(p => {
      const fullName = `${p.first_name} ${p.last_name_father} ${p.last_name_mother}`.toLowerCase();
      const cleanSearch = searchQuery.toLowerCase();
      return fullName.includes(cleanSearch) || p.rut.toLowerCase().includes(cleanSearch);
    });

    return {
      groupedList: filteredGroupedList,
      availableMonths: sortedUniqueMonths
    };
  };

  const { groupedList, availableMonths } = getGroupedData();

  return (
    <div className="space-y-6 animate-in fade-in duration-300 pb-20">
      
      {/* Dynamic CSS Print Overrides */}
      <style dangerouslySetInnerHTML={{ __html: `
        @page {
          size: ${reportView === 'summary' ? 'landscape' : 'portrait'};
          margin: 8mm;
        }
        @media print {
          /* Hide standard dashboard chrome */
          aside, nav, header, [data-sidebar], .no-print {
            display: none !important;
          }
          /* Reset root wrappers */
          body, html, main, div.flex.h-screen, .h-screen {
            background: white !important;
            color: black !important;
            height: auto !important;
            overflow: visible !important;
            display: block !important;
            padding: 0 !important;
            margin: 0 !important;
          }
          /* Page break per person wrapper */
          .page-break {
            page-break-after: always !important;
            break-after: page !important;
            border: none !important;
            box-shadow: none !important;
            padding: 0 !important;
            margin: 0 0 20px 0 !important;
            background: white !important;
            display: block !important;
          }
          /* Hide printing elements that look like inputs */
          .print-text-only {
            display: inline-block !important;
          }
          .print-hidden-input {
            display: none !important;
          }
          /* Compact table layouts in print */
          table {
            width: 100% !important;
            border-collapse: collapse !important;
          }
          th, td {
            padding: 4px 6px !important;
            font-size: 11px !important;
            border: 1px solid #cbd5e1 !important;
          }
          th {
            background-color: #f1f5f9 !important;
            color: #0f172a !important;
            font-weight: 700 !important;
          }
          .print-card-flat {
            border: none !important;
            box-shadow: none !important;
            padding: 0 !important;
            margin: 0 !important;
            background: transparent !important;
          }
        }
      ` }} />

      {/* FILTER BAR (no-print) */}
      <Card className="no-print border-slate-200 shadow-sm bg-white dark:bg-slate-900">
        <CardHeader className="pb-3 border-b border-slate-100 dark:border-slate-800">
          <CardTitle className="text-lg font-bold flex items-center gap-2 text-slate-800 dark:text-slate-100">
            Filtros del Reporte de Liquidaciones
          </CardTitle>
        </CardHeader>
        <CardContent className="pt-5 space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
            
            <div className="space-y-1.5">
              <Label htmlFor="from-date" className="text-xs font-semibold text-slate-500">Fecha Desde</Label>
              <Input
                id="from-date"
                type="date"
                value={from}
                onChange={e => setFrom(e.target.value)}
                className="h-9"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="to-date" className="text-xs font-semibold text-slate-500">Fecha Hasta</Label>
              <Input
                id="to-date"
                type="date"
                value={to}
                onChange={e => setTo(e.target.value)}
                className="h-9"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="company-select" className="text-xs font-semibold text-slate-500">Empresa / Cliente</Label>
              <select
                id="company-select"
                value={companyId}
                onChange={e => setCompanyId(e.target.value)}
                className="flex h-9 w-full rounded-md border border-slate-200 bg-white px-3 py-1 text-sm shadow-sm transition-colors file:border-0 file:bg-transparent file:text-sm file:font-medium placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-800 dark:bg-slate-950"
              >
                <option value="">Todas las empresas</option>
                {companies.map(c => (
                  <option key={c.id} value={c.id}>{c.name}</option>
                ))}
              </select>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="status-select" className="text-xs font-semibold text-slate-500">Estado de Pago</Label>
              <select
                id="status-select"
                value={paymentStatus}
                onChange={e => setPaymentStatus(e.target.value)}
                className="flex h-9 w-full rounded-md border border-slate-200 bg-white px-3 py-1 text-sm shadow-sm transition-colors file:border-0 file:bg-transparent file:text-sm file:font-medium placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-800 dark:bg-slate-950"
              >
                <option value="todos">Todos los registros</option>
                <option value="pendientes">Solo Pendientes</option>
                <option value="pagados">Solo Liquidados (Cualquier mes)</option>
                {availableMonths.map(m => (
                  <option key={m} value={m}>Liquidado en {formatMonthName(m)}</option>
                ))}
              </select>
            </div>

          </div>

          <div className="flex flex-wrap items-center justify-between gap-4 pt-2 border-t border-slate-100 dark:border-slate-800">
            <div className="flex flex-wrap items-center gap-3 w-full sm:w-auto">
              <div className="relative w-full max-w-sm sm:w-[260px]">
                <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-slate-400" />
                <Input
                  type="search"
                  placeholder="Buscar por colaborador o RUT..."
                  value={searchQuery}
                  onChange={e => setSearchQuery(e.target.value)}
                  className="pl-9 h-9"
                />
              </div>
              
              <div className="flex items-center gap-1 bg-slate-100 dark:bg-slate-850 p-0.5 rounded-lg border border-slate-200/60 dark:border-slate-800/40 no-print">
                <Button
                  type="button"
                  size="sm"
                  variant={reportView === 'detailed' ? 'secondary' : 'ghost'}
                  onClick={() => setReportView('detailed')}
                  className={cn(
                    "h-7 text-xs px-3 font-bold rounded-md transition-all",
                    reportView === 'detailed' ? "bg-white dark:bg-slate-950 text-slate-800 dark:text-slate-200 shadow-sm border border-slate-200/20" : "text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
                  )}
                >
                  Detallado
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={reportView === 'summary' ? 'secondary' : 'ghost'}
                  onClick={() => setReportView('summary')}
                  className={cn(
                    "h-7 text-xs px-3 font-bold rounded-md transition-all",
                    reportView === 'summary' ? "bg-white dark:bg-slate-950 text-slate-800 dark:text-slate-200 shadow-sm border border-slate-200/20" : "text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
                  )}
                >
                  Resumido
                </Button>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                onClick={() => openBonusModal()}
                className="h-9 bg-emerald-600 text-white hover:bg-emerald-700 font-semibold no-print shadow-sm"
              >
                <Plus className="h-4 w-4 mr-1.5" />
                Agregar Bono Especial
              </Button>

              <Button
                variant="outline"
                size="sm"
                onClick={handleSearch}
                disabled={loading || isPending}
                className="h-9 border-slate-200 text-slate-600 hover:text-slate-900"
              >
                {loading || isPending ? (
                  <Loader2 className="h-4 w-4 animate-spin mr-2" />
                ) : (
                  <RefreshCw className="h-4 w-4 mr-2" />
                )}
                Actualizar Filtros
              </Button>

              <Button
                size="sm"
                onClick={() => window.print()}
                disabled={groupedList.length === 0}
                className="h-9 bg-orange-600 text-white hover:bg-orange-700"
              >
                <Printer className="h-4 w-4 mr-2" />
                Imprimir Reporte
              </Button>

              <Button
                size="sm"
                onClick={handleDownloadExcel}
                disabled={groupedList.length === 0}
                className="h-9 bg-emerald-700 text-white hover:bg-emerald-800 no-print"
              >
                <Download className="h-4 w-4 mr-2" />
                Descargar Excel
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* REPORT CONTENT */}
      {loading ? (
        <div className="flex flex-col items-center justify-center py-24 text-slate-400 space-y-3">
          <Loader2 className="h-10 w-10 animate-spin text-orange-500" />
          <p className="text-sm">Buscando y agrupando liquidaciones...</p>
        </div>
      ) : groupedList.length === 0 ? (
        <Card className="border-dashed border-2 border-slate-200 dark:border-slate-800">
          <CardContent className="py-16 text-center text-slate-500 flex flex-col items-center justify-center space-y-2">
            <AlertCircle className="w-8 h-8 text-slate-400" />
            <p className="font-medium text-slate-600 dark:text-slate-400">No se encontraron registros de turnos extras o transportes propios.</p>
            <p className="text-xs text-slate-400">Asegúrate de ajustar el rango de fechas u otros filtros.</p>
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-10">
          {reportView === 'summary' ? (
            <Card className="bg-white dark:bg-slate-900 p-6 rounded-xl border border-slate-200 dark:border-slate-800 shadow-sm transition-all duration-200 print-card-flat">
              <CardHeader className="px-0 pt-0 pb-4 border-b border-slate-100 dark:border-slate-850 flex flex-row items-center justify-between">
                <div>
                  <CardTitle className="text-base font-black text-slate-900 dark:text-slate-100 uppercase tracking-tight leading-tight">
                    Resumen de Liquidación de Bonos
                  </CardTitle>
                  <div className="flex flex-wrap gap-x-4 gap-y-1 mt-1 text-xs text-slate-500 font-medium">
                    <span>Período: <strong className="text-slate-700 dark:text-slate-300 font-bold">{format(parseISO(from), 'dd/MM/yyyy')}</strong> al <strong className="text-slate-700 dark:text-slate-300 font-bold">{format(parseISO(to), 'dd/MM/yyyy')}</strong></span>
                  </div>
                </div>
                <div className="text-right text-[10px] text-slate-400 uppercase tracking-wider font-semibold">
                  Reporte Resumido
                </div>
              </CardHeader>
              <CardContent className="px-0 pt-4">
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="bg-slate-50 dark:bg-slate-900/60 text-[10px] uppercase font-bold text-slate-500 border-b border-slate-200 dark:border-slate-800">
                        <th className="px-3 py-2.5 border-r border-slate-200 dark:border-slate-800">Colaborador</th>
                        <th className="px-3 py-2.5 border-r border-slate-200 dark:border-slate-800">RUT</th>
                        <th className="px-3 py-2.5 border-r border-slate-200 dark:border-slate-800">Empresa</th>
                        <th className="px-3 py-2.5 text-center border-r border-slate-200 dark:border-slate-800">Turnos</th>
                        <th className="px-3 py-2.5 text-right border-r border-slate-200 dark:border-slate-800">Valor Turnos</th>
                        <th className="px-3 py-2.5 text-center border-r border-slate-200 dark:border-slate-800">Transp.</th>
                        <th className="px-3 py-2.5 text-right border-r border-slate-200 dark:border-slate-800">Valor Transp.</th>
                        <th className="px-3 py-2.5 text-center border-r border-slate-200 dark:border-slate-800 text-cyan-800 dark:text-cyan-300">Stall</th>
                        <th className="px-3 py-2.5 text-right border-r border-slate-200 dark:border-slate-800 text-cyan-800 dark:text-cyan-300">Valor Stall</th>
                        <th className="px-3 py-2.5 border-r border-slate-200 dark:border-slate-800 text-cyan-800 dark:text-cyan-300">OTs Stall</th>
                        <th className="px-3 py-2.5 text-center border-r border-slate-200 dark:border-slate-800 text-purple-800 dark:text-purple-300">Derrame</th>
                        <th className="px-3 py-2.5 text-right border-r border-slate-200 dark:border-slate-800 text-purple-800 dark:text-purple-300">Valor Derr.</th>
                        <th className="px-3 py-2.5 border-r border-slate-200 dark:border-slate-800 text-purple-800 dark:text-purple-300">OTs Derrame</th>
                        <th className="px-3 py-2.5 text-center border-r border-slate-200 dark:border-slate-800">Otros</th>
                        <th className="px-3 py-2.5 text-right border-r border-slate-200 dark:border-slate-800">Valor Otros</th>
                        <th className="px-3 py-2.5 text-right">Total a Pago</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-900 text-xs">
                      {groupedList.map((person) => {
                        const shiftVal = person.shiftsCount * 40000;
                        const transportVal = person.transportsCount * 14000;
                        const totalVal = shiftVal + transportVal + person.bonusesTotal;

                        return (
                          <tr key={person.id} className="hover:bg-slate-50/50 dark:hover:bg-slate-900/10 transition-colors">
                            <td className="px-3 py-3 font-bold text-slate-900 dark:text-slate-100 uppercase border-r border-slate-100 dark:border-slate-900">
                              {person.first_name} {person.last_name_father} {person.last_name_mother}
                            </td>
                            <td className="px-3 py-3 font-mono text-slate-600 dark:text-slate-400 border-r border-slate-100 dark:border-slate-900 whitespace-nowrap">
                              {person.rut}
                            </td>
                            <td className="px-3 py-3 border-r border-slate-100 dark:border-slate-900 text-slate-600 dark:text-slate-400">
                              {person.companyName}
                            </td>
                            <td className="px-3 py-3 text-center font-bold border-r border-slate-100 dark:border-slate-900">
                              {person.shiftsCount}
                            </td>
                            <td className="px-3 py-3 text-right font-mono text-slate-700 dark:text-slate-300 border-r border-slate-100 dark:border-slate-900">
                              {formatCurrency(shiftVal)}
                            </td>
                            <td className="px-3 py-3 text-center font-bold border-r border-slate-100 dark:border-slate-900">
                              {person.transportsCount}
                            </td>
                            <td className="px-3 py-3 text-right font-mono text-slate-700 dark:text-slate-300 border-r border-slate-100 dark:border-slate-900">
                              {formatCurrency(transportVal)}
                            </td>
                            <td className="px-3 py-3 text-center font-bold border-r border-slate-100 dark:border-slate-900 text-cyan-700 dark:text-cyan-400">
                              {person.stallCount}
                            </td>
                            <td className="px-3 py-3 text-right font-mono text-slate-700 dark:text-slate-300 border-r border-slate-100 dark:border-slate-900">
                              {formatCurrency(person.stallTotal)}
                            </td>
                            <td className="px-3 py-3 font-mono text-[11px] text-slate-600 dark:text-slate-400 border-r border-slate-100 dark:border-slate-900 max-w-[160px] truncate" title={person.stallOtString}>
                              {person.stallOtString}
                            </td>
                            <td className="px-3 py-3 text-center font-bold border-r border-slate-100 dark:border-slate-900 text-purple-700 dark:text-purple-400">
                              {person.derrameCount}
                            </td>
                            <td className="px-3 py-3 text-right font-mono text-slate-700 dark:text-slate-300 border-r border-slate-100 dark:border-slate-900">
                              {formatCurrency(person.derrameTotal)}
                            </td>
                            <td className="px-3 py-3 font-mono text-[11px] text-slate-600 dark:text-slate-400 border-r border-slate-100 dark:border-slate-900 max-w-[160px] truncate" title={person.derrameOtString}>
                              {person.derrameOtString}
                            </td>
                            <td className="px-3 py-3 text-center font-bold border-r border-slate-100 dark:border-slate-900 text-teal-700 dark:text-teal-400">
                              {person.otherBonusesCount}
                            </td>
                            <td className="px-3 py-3 text-right font-mono text-slate-700 dark:text-slate-300 border-r border-slate-100 dark:border-slate-900">
                              {formatCurrency(person.otherBonusesTotal)}
                            </td>
                            <td className="px-3 py-3 text-right font-black text-emerald-600 dark:text-emerald-400">
                              {formatCurrency(totalVal)}
                            </td>
                          </tr>
                        );
                      })}
                      
                      {/* Totales Generales */}
                      <tr className="bg-slate-50 dark:bg-slate-900 font-bold border-t border-slate-200 dark:border-slate-800 text-xs">
                        <td colSpan={3} className="px-3 py-3 text-right uppercase tracking-wider text-slate-500 border-r border-slate-200 dark:border-slate-800">
                          Totales Generales:
                        </td>
                        <td className="px-3 py-3 text-center border-r border-slate-200 dark:border-slate-800">
                          {groupedList.reduce((acc, p) => acc + p.shiftsCount, 0)}
                        </td>
                        <td className="px-3 py-3 text-right font-mono border-r border-slate-200 dark:border-slate-800 text-slate-800 dark:text-slate-200">
                          {formatCurrency(groupedList.reduce((acc, p) => acc + p.shiftsCount * 40000, 0))}
                        </td>
                        <td className="px-3 py-3 text-center border-r border-slate-200 dark:border-slate-800">
                          {groupedList.reduce((acc, p) => acc + p.transportsCount, 0)}
                        </td>
                        <td className="px-3 py-3 text-right font-mono border-r border-slate-200 dark:border-slate-800 text-slate-800 dark:text-slate-200">
                          {formatCurrency(groupedList.reduce((acc, p) => acc + p.transportsCount * 14000, 0))}
                        </td>
                        <td className="px-3 py-3 text-center border-r border-slate-200 dark:border-slate-800 text-cyan-700 dark:text-cyan-400">
                          {groupedList.reduce((acc, p) => acc + p.stallCount, 0)}
                        </td>
                        <td className="px-3 py-3 text-right font-mono border-r border-slate-200 dark:border-slate-800 text-slate-800 dark:text-slate-200">
                          {formatCurrency(groupedList.reduce((acc, p) => acc + p.stallTotal, 0))}
                        </td>
                        <td className="px-3 py-3 border-r border-slate-200 dark:border-slate-800 text-[10px] text-slate-400 italic">
                          -
                        </td>
                        <td className="px-3 py-3 text-center border-r border-slate-200 dark:border-slate-800 text-purple-700 dark:text-purple-400">
                          {groupedList.reduce((acc, p) => acc + p.derrameCount, 0)}
                        </td>
                        <td className="px-3 py-3 text-right font-mono border-r border-slate-200 dark:border-slate-800 text-slate-800 dark:text-slate-200">
                          {formatCurrency(groupedList.reduce((acc, p) => acc + p.derrameTotal, 0))}
                        </td>
                        <td className="px-3 py-3 border-r border-slate-200 dark:border-slate-800 text-[10px] text-slate-400 italic">
                          -
                        </td>
                        <td className="px-3 py-3 text-center border-r border-slate-200 dark:border-slate-800 text-teal-700 dark:text-teal-400">
                          {groupedList.reduce((acc, p) => acc + p.otherBonusesCount, 0)}
                        </td>
                        <td className="px-3 py-3 text-right font-mono border-r border-slate-200 dark:border-slate-800 text-slate-800 dark:text-slate-200">
                          {formatCurrency(groupedList.reduce((acc, p) => acc + p.otherBonusesTotal, 0))}
                        </td>
                        <td className="px-3 py-3 text-right font-mono text-emerald-600 dark:text-emerald-400 text-sm">
                          {formatCurrency(groupedList.reduce((acc, p) => acc + (p.shiftsCount * 40000 + p.transportsCount * 14000 + p.bonusesTotal), 0))}
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </CardContent>
            </Card>
          ) : (
            groupedList.map((person, index) => {
              const shiftVal = person.shiftsCount * 40000;
              const transportVal = person.transportsCount * 14000;
              const totalVal = shiftVal + transportVal + person.bonusesTotal;

              const selectedShiftsCount = (selectedShifts[person.id] || []).length;
              const selectedTransportsCount = (selectedTransports[person.id] || []).length;
              const selectedBonusesCount = (selectedBonuses[person.id] || []).length;
              const totalSelected = selectedShiftsCount + selectedTransportsCount + selectedBonusesCount;

              return (
                <div
                  key={person.id}
                  className={cn(
                    "bg-white dark:bg-slate-900 p-6 rounded-xl border border-slate-200 dark:border-slate-800 shadow-sm transition-all duration-200 page-break",
                    index < groupedList.length - 1 && "print:break-after-page"
                  )}
                >
                  {/* 1. Header del Reporte */}
                  <div className="flex flex-col md:flex-row md:items-center justify-between pb-4 border-b border-slate-100 dark:border-slate-800 gap-4">
                    <div>
                      <h2 className="text-lg font-black text-slate-900 dark:text-slate-100 uppercase tracking-tight leading-tight">
                        {person.first_name} {person.last_name_father} {person.last_name_mother}
                      </h2>
                      <div className="flex flex-wrap gap-x-4 gap-y-1 mt-1 text-xs text-slate-500 font-medium">
                        <span>RUT: <strong className="text-slate-700 dark:text-slate-300 font-bold">{person.rut}</strong></span>
                        <span className="hidden md:inline text-slate-300">|</span>
                        <span>Empresa: <strong className="text-slate-700 dark:text-slate-300 font-bold">{person.companyName}</strong></span>
                      </div>
                    </div>
                    <div className="text-left md:text-right font-medium text-xs text-slate-500">
                      <div>Período: <strong>{format(parseISO(from), 'dd/MM/yyyy')}</strong> al <strong>{format(parseISO(to), 'dd/MM/yyyy')}</strong></div>
                      <div className="mt-0.5 text-[10px] text-slate-400 uppercase tracking-wider font-semibold">Liquidación de Bonos</div>
                    </div>
                  </div>

                  {/* 2. Resumen de Pago (Arriba del reporte) */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 gap-3 my-6">
                    
                    {/* Card 1: Turnos a Pago */}
                    <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-950/20 flex items-start gap-3">
                      <div className="p-2 bg-orange-50 dark:bg-orange-950/30 rounded-lg text-orange-600 dark:text-orange-400">
                        <Calendar className="w-5 h-5" />
                      </div>
                      <div>
                        <div className="text-[10px] font-bold text-slate-500 uppercase tracking-wider">Turnos a Pago</div>
                        <div className="text-lg font-black text-slate-800 dark:text-slate-100 mt-0.5">
                          {person.shiftsCount} <span className="text-xs font-medium text-slate-400">c/u</span>
                        </div>
                        <div className="text-xs font-bold text-orange-600 dark:text-orange-400 mt-0.5">
                          {formatCurrency(shiftVal)} <span className="text-[9px] text-slate-400 dark:text-slate-500 font-normal">({person.shiftsCount} x $40.000)</span>
                        </div>
                      </div>
                    </div>

                    {/* Card 2: Transportes Nocturnos */}
                    <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-950/20 flex items-start gap-3">
                      <div className="p-2 bg-indigo-50 dark:bg-indigo-950/30 rounded-lg text-indigo-600 dark:text-indigo-400">
                        <Landmark className="w-5 h-5" />
                      </div>
                      <div>
                        <div className="text-[10px] font-bold text-slate-500 uppercase tracking-wider">Transportes Nocturnos</div>
                        <div className="text-lg font-black text-slate-800 dark:text-slate-100 mt-0.5">
                          {person.transportsCount} <span className="text-xs font-medium text-slate-400">c/u</span>
                        </div>
                        <div className="text-xs font-bold text-indigo-600 dark:text-indigo-400 mt-0.5">
                          {formatCurrency(transportVal)} <span className="text-[9px] text-slate-400 dark:text-slate-500 font-normal">({person.transportsCount} x $14.000)</span>
                        </div>
                      </div>
                    </div>

                    {/* Card 3: Bonos Stall */}
                    <div className="p-4 rounded-xl border-2 border-cyan-300 dark:border-cyan-800 bg-gradient-to-br from-cyan-50/70 to-sky-50/40 dark:from-cyan-950/20 dark:to-sky-950/20 flex flex-col justify-between shadow-xs">
                      <div>
                        <div className="flex items-center justify-between">
                          <div className="flex items-center gap-1.5">
                            <div className="p-1 bg-cyan-600 text-white rounded-md">
                              <FileText className="w-3.5 h-3.5" />
                            </div>
                            <span className="text-[10px] font-black text-cyan-900 dark:text-cyan-300 uppercase tracking-wider">
                              Bonos Stall
                            </span>
                          </div>
                          <span className="text-xs font-black text-cyan-700 dark:text-cyan-300">
                            {person.stallCount} <span className="text-[10px] font-normal text-cyan-600/80">OTs</span>
                          </span>
                        </div>
                        <div className="text-lg font-black text-cyan-700 dark:text-cyan-400 mt-1">
                          {formatCurrency(person.stallTotal)}
                        </div>
                        <div className="text-[10px] font-medium text-cyan-800/80 dark:text-cyan-300/80 mt-0.5">
                          {person.stallCount > 0 ? `(${person.stallCount} x $8.000)` : <span className="text-slate-400">Sin OTs Stall</span>}
                        </div>
                      </div>

                      {person.stallCount > 0 && (
                        <div className="mt-2.5 pt-2 border-t border-cyan-200/80 dark:border-cyan-800/60 flex items-center gap-1.5 no-print">
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => copyToClipboard(formatCurrency(person.stallTotal), `Monto Stall copiado: ${formatCurrency(person.stallTotal)}`)}
                            className="h-6 px-1.5 text-[9px] font-bold border-cyan-300 dark:border-cyan-700 text-cyan-800 dark:text-cyan-200 bg-white/90 dark:bg-slate-900 hover:bg-cyan-100 flex items-center gap-1 flex-1 justify-center shadow-xs"
                            title="Copiar monto total de bonos Stall"
                          >
                            <Copy className="w-2.5 h-2.5 text-cyan-600" />
                            <span>Monto</span>
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => copyToClipboard(person.stallOtString, `OTs Stall copiadas: ${person.stallOtString}`)}
                            className="h-6 px-1.5 text-[9px] font-bold border-cyan-300 dark:border-cyan-700 text-cyan-800 dark:text-cyan-200 bg-white/90 dark:bg-slate-900 hover:bg-cyan-100 flex items-center gap-1 flex-1 justify-center shadow-xs"
                            title="Copiar listado de OTs Stall"
                          >
                            <Copy className="w-2.5 h-2.5 text-cyan-600" />
                            <span>OTs</span>
                          </Button>
                        </div>
                      )}
                    </div>

                    {/* Card 4: Bonos Derrame */}
                    <div className="p-4 rounded-xl border-2 border-purple-300 dark:border-purple-800 bg-gradient-to-br from-purple-50/70 to-fuchsia-50/40 dark:from-purple-950/20 dark:to-fuchsia-950/20 flex flex-col justify-between shadow-xs">
                      <div>
                        <div className="flex items-center justify-between">
                          <div className="flex items-center gap-1.5">
                            <div className="p-1 bg-purple-600 text-white rounded-md">
                              <FileText className="w-3.5 h-3.5" />
                            </div>
                            <span className="text-[10px] font-black text-purple-900 dark:text-purple-300 uppercase tracking-wider">
                              Bonos Derrame
                            </span>
                          </div>
                          <span className="text-xs font-black text-purple-700 dark:text-purple-300">
                            {person.derrameCount} <span className="text-[10px] font-normal text-purple-600/80">OTs</span>
                          </span>
                        </div>
                        <div className="text-lg font-black text-purple-700 dark:text-purple-400 mt-1">
                          {formatCurrency(person.derrameTotal)}
                        </div>
                        <div className="text-[10px] font-medium text-purple-800/80 dark:text-purple-300/80 mt-0.5">
                          {person.derrameCount > 0 ? `(${person.derrameCount} x $16.500)` : <span className="text-slate-400">Sin OTs Derrame</span>}
                        </div>
                      </div>

                      {person.derrameCount > 0 && (
                        <div className="mt-2.5 pt-2 border-t border-purple-200/80 dark:border-purple-800/60 flex items-center gap-1.5 no-print">
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => copyToClipboard(formatCurrency(person.derrameTotal), `Monto Derrame copiado: ${formatCurrency(person.derrameTotal)}`)}
                            className="h-6 px-1.5 text-[9px] font-bold border-purple-300 dark:border-purple-700 text-purple-800 dark:text-purple-200 bg-white/90 dark:bg-slate-900 hover:bg-purple-100 flex items-center gap-1 flex-1 justify-center shadow-xs"
                            title="Copiar monto total de bonos Derrame"
                          >
                            <Copy className="w-2.5 h-2.5 text-purple-600" />
                            <span>Monto</span>
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => copyToClipboard(person.derrameOtString, `OTs Derrame copiadas: ${person.derrameOtString}`)}
                            className="h-6 px-1.5 text-[9px] font-bold border-purple-300 dark:border-purple-700 text-purple-800 dark:text-purple-200 bg-white/90 dark:bg-slate-900 hover:bg-purple-100 flex items-center gap-1 flex-1 justify-center shadow-xs"
                            title="Copiar listado de OTs Derrame"
                          >
                            <Copy className="w-2.5 h-2.5 text-purple-600" />
                            <span>OTs</span>
                          </Button>
                        </div>
                      )}
                    </div>

                    {/* Card 4: Otros Bonos (Texto Libre) */}
                    <div className="p-4 rounded-xl border border-teal-200 dark:border-teal-900 bg-teal-50/20 dark:bg-teal-950/10 flex items-start gap-3">
                      <div className="p-2 bg-teal-500/10 rounded-lg text-teal-600 dark:text-teal-400">
                        <Gift className="w-5 h-5" />
                      </div>
                      <div>
                        <div className="text-[10px] font-bold text-slate-500 uppercase tracking-wider">Otros Bonos</div>
                        <div className="text-lg font-black text-slate-800 dark:text-slate-100 mt-0.5">
                          {person.otherBonusesCount} <span className="text-xs font-medium text-slate-400">c/u</span>
                        </div>
                        <div className="text-xs font-bold text-teal-600 dark:text-teal-400 mt-0.5">
                          {formatCurrency(person.otherBonusesTotal)} <span className="text-[9px] text-slate-400 dark:text-slate-500 font-normal">({person.otherBonusesCount} reg.)</span>
                        </div>
                        <div className="text-[9px] text-slate-400 dark:text-slate-500 mt-0.5">
                          Reparación, zapatos, etc.
                        </div>
                      </div>
                    </div>

                    {/* Card 5: Total Líquido a Pago */}
                    <div className="p-4 rounded-xl border border-emerald-200 dark:border-emerald-900 bg-emerald-50/20 dark:bg-emerald-950/10 flex items-start gap-3">
                      <div className="p-2 bg-emerald-500/10 rounded-lg text-emerald-600 dark:text-emerald-400 animate-pulse">
                        <DollarSign className="w-5 h-5" />
                      </div>
                      <div>
                        <div className="text-[10px] font-bold text-slate-500 uppercase tracking-wider">Total Líquido a Pago</div>
                        <div className="text-lg font-black text-emerald-600 dark:text-emerald-400 mt-0.5">
                          {formatCurrency(totalVal)}
                        </div>
                        <div className="text-[10px] text-slate-400 mt-0.5 font-medium">Bono total acumulado</div>
                      </div>
                    </div>

                  </div>

                  {/* 3. Bulk Month Update (no-print) */}
                  <div className="no-print bg-slate-50 dark:bg-slate-900/40 border border-slate-150 dark:border-slate-800/80 p-3 rounded-lg flex flex-wrap items-center justify-between gap-4 mb-6 transition-all">
                    <div className="flex items-center gap-2">
                      <Landmark className="w-4 h-4 text-slate-400" />
                      <span className="text-xs font-bold text-slate-600 dark:text-slate-400 uppercase tracking-wider">Acción en lote:</span>
                      <span className="text-xs text-slate-500">
                        {totalSelected > 0 
                          ? `Aplicar mes a los ${totalSelected} registros seleccionados (${selectedShiftsCount} turnos, ${selectedTransportsCount} transportes, ${selectedBonusesCount} bonos esp.)` 
                          : 'Selecciona registros con las casillas de la tabla para aplicar acción en lote'}
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <Input
                        type="month"
                        value={bulkMonths[person.id] || ''}
                        onChange={e => setBulkMonths(prev => ({ ...prev, [person.id]: e.target.value }))}
                        className="h-8 text-xs w-[140px]"
                      />
                      <Button
                        size="sm"
                        onClick={() => handleBulkUpdate(person.id)}
                        disabled={totalSelected === 0}
                        className="h-8 text-xs bg-slate-800 text-white hover:bg-slate-900 disabled:opacity-40"
                      >
                        Aplicar a Seleccionados
                      </Button>
                    </div>
                  </div>

                  {/* 4. Tabla de Turnos (NEVER use the word "extra") */}
                  {person.shiftsCount > 0 && (
                    <div className="mb-6 space-y-2">
                      <h3 className="text-xs font-black text-slate-900 dark:text-slate-200 uppercase tracking-wider border-l-2 border-orange-500 pl-2">
                        Detalle de Turnos
                      </h3>
                      <div className="border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden bg-white dark:bg-slate-950">
                        <table className="w-full text-left border-collapse">
                          <thead>
                            <tr className="bg-slate-50 dark:bg-slate-900 text-[10px] uppercase font-bold text-slate-500 border-b border-slate-200 dark:border-slate-800">
                              <th className="px-3 py-2 w-[40px] text-center no-print border-r border-slate-200 dark:border-slate-800">
                                <input
                                  type="checkbox"
                                  checked={person.shifts.length > 0 && (selectedShifts[person.id] || []).length === person.shifts.length}
                                  onChange={() => toggleAllShifts(person.id, person.shifts)}
                                  className="rounded border-slate-350 focus:ring-0 cursor-pointer h-3.5 w-3.5 text-orange-600"
                                />
                              </th>
                              <th className="px-4 py-2 border-r border-slate-200 dark:border-slate-800">Fecha</th>
                              <th className="px-4 py-2 border-r border-slate-200 dark:border-slate-800">Turno</th>
                              <th className="px-4 py-2 border-r border-slate-200 dark:border-slate-800">Horario</th>
                              <th className="px-4 py-2 border-r border-slate-200 dark:border-slate-800">Ubicación (Área / Puesto)</th>
                              <th className="px-4 py-2 w-[180px]">Mes de Pago</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100 dark:divide-slate-900 text-xs">
                            {person.shifts.map((s: any) => {
                              const isSaving = savingRows[s.id];
                              const isSelected = (selectedShifts[person.id] || []).includes(s.id);
                              return (
                                <tr key={s.id} className={cn(
                                  "hover:bg-slate-50/50 dark:hover:bg-slate-900/10 transition-colors",
                                  isSelected && "bg-orange-50/20 dark:bg-orange-950/5"
                                )}>
                                  <td className="px-3 py-2 text-center no-print border-r border-slate-100 dark:border-slate-900">
                                    <input
                                      type="checkbox"
                                      checked={isSelected}
                                      onChange={() => toggleShiftSelection(person.id, s.id)}
                                      disabled={isSaving}
                                      className="rounded border-slate-350 focus:ring-0 cursor-pointer h-3.5 w-3.5 text-orange-600"
                                    />
                                  </td>
                                  <td className="px-4 py-2 font-medium capitalize border-r border-slate-100 dark:border-slate-900">
                                    {format(parseISO(s.date), "eeee dd/MM/yyyy", { locale: es })}
                                  </td>
                                  <td className="px-4 py-2 font-semibold text-slate-700 dark:text-slate-300 border-r border-slate-100 dark:border-slate-900">
                                    {s.shift?.name}
                                  </td>
                                  <td className="px-4 py-2 font-mono text-[10px] text-slate-500 border-r border-slate-100 dark:border-slate-900">
                                    {s.shift?.start_time?.substring(0, 5)} - {s.shift?.end_time?.substring(0, 5)}
                                  </td>
                                  <td className="px-4 py-2 border-r border-slate-100 dark:border-slate-900 text-slate-600 dark:text-slate-400">
                                    <strong>{s.area?.name || 'N/A'}</strong>
                                    <span className="text-slate-300 mx-1.5">/</span>
                                    <span>{s.position?.name || 'N/A'}</span>
                                  </td>
                                  <td className="px-4 py-1.5 flex items-center justify-between gap-2 h-9">
                                    {/* Print Mode Text */}
                                    <span className="hidden print-text-only text-xs font-bold text-slate-700 dark:text-slate-300">
                                      {formatMonthName(s.paid_month)}
                                    </span>

                                    {/* Interactive Input (no-print) */}
                                    <div className="flex items-center gap-1 w-full print-hidden-input">
                                      <Input
                                        type="month"
                                        value={s.paid_month || ''}
                                        onChange={e => handleUpdateShiftPaidMonth(s.id, e.target.value)}
                                        disabled={isSaving}
                                        className="h-7 text-xs flex-grow py-0 px-2"
                                      />
                                      {isSaving ? (
                                        <Loader2 className="w-3.5 h-3.5 animate-spin text-slate-400" />
                                      ) : s.paid_month ? (
                                        <Check className="w-3.5 h-3.5 text-emerald-500" />
                                      ) : null}
                                    </div>
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}

                  {/* 5. Tabla de Transportes (Llamado Transporte Nocturno) */}
                  {person.transportsCount > 0 && (
                    <div className="space-y-2">
                      <h3 className="text-xs font-black text-slate-900 dark:text-slate-200 uppercase tracking-wider border-l-2 border-indigo-500 pl-2">
                        Detalle de Transportes Nocturnos
                      </h3>
                      <div className="border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden bg-white dark:bg-slate-950">
                        <table className="w-full text-left border-collapse">
                          <thead>
                            <tr className="bg-slate-50 dark:bg-slate-900 text-[10px] uppercase font-bold text-slate-500 border-b border-slate-200 dark:border-slate-800">
                              <th className="px-3 py-2 w-[40px] text-center no-print border-r border-slate-200 dark:border-slate-800">
                                <input
                                  type="checkbox"
                                  checked={person.transports.length > 0 && (selectedTransports[person.id] || []).length === person.transports.length}
                                  onChange={() => toggleAllTransports(person.id, person.transports)}
                                  className="rounded border-slate-350 focus:ring-0 cursor-pointer h-3.5 w-3.5 text-orange-600"
                                />
                              </th>
                              <th className="px-4 py-2 border-r border-slate-200 dark:border-slate-800">Fecha</th>
                              <th className="px-4 py-2 border-r border-slate-200 dark:border-slate-800">Concepto</th>
                              <th className="px-4 py-2 border-r border-slate-200 dark:border-slate-800">Tipo</th>
                              <th className="px-4 py-2 border-r border-slate-200 dark:border-slate-800">Turno Asociado (Horario / Ubicación)</th>
                              <th className="px-4 py-2 w-[180px]">Mes de Pago</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100 dark:divide-slate-900 text-xs">
                            {person.transports.map((t: any) => {
                              const isSaving = savingRows[t.id];
                              const isSelected = (selectedTransports[person.id] || []).includes(t.id);
                              const asg = t.assignment || {};
                              return (
                                <tr key={t.id} className={cn(
                                  "hover:bg-slate-50/50 dark:hover:bg-slate-900/10 transition-colors",
                                  isSelected && "bg-indigo-50/20 dark:bg-indigo-950/5"
                                )}>
                                  <td className="px-3 py-2 text-center no-print border-r border-slate-100 dark:border-slate-900">
                                    <input
                                      type="checkbox"
                                      checked={isSelected}
                                      onChange={() => toggleTransportSelection(person.id, t.id)}
                                      disabled={isSaving}
                                      className="rounded border-slate-350 focus:ring-0 cursor-pointer h-3.5 w-3.5 text-orange-600"
                                    />
                                  </td>
                                  <td className="px-4 py-2 font-medium capitalize border-r border-slate-100 dark:border-slate-900">
                                    {format(parseISO(t.date), "eeee dd/MM/yyyy", { locale: es })}
                                  </td>
                                  <td className="px-4 py-2 font-bold text-indigo-700 dark:text-indigo-400 border-r border-slate-100 dark:border-slate-900">
                                    {t.observations?.startsWith('Recogida a') ? t.observations : 'Transporte Nocturno'}
                                  </td>
                                  <td className="px-4 py-2 border-r border-slate-100 dark:border-slate-900">
                                    <span className={cn(
                                      "px-1.5 py-0.5 rounded text-[10px] font-bold",
                                      t.type === 'ENTRADA' ? "bg-blue-50 text-blue-700 dark:bg-blue-950/20 dark:text-blue-400" : "bg-purple-50 text-purple-700 dark:bg-purple-950/20 dark:text-purple-400"
                                    )}>
                                      {t.type === 'ENTRADA' ? 'Ingreso (Entrada)' : 'Egreso (Salida)'}
                                    </span>
                                  </td>
                                  <td className="px-4 py-2 border-r border-slate-100 dark:border-slate-900 text-slate-600 dark:text-slate-400">
                                    {asg.shift ? (
                                      <>
                                        <strong className="text-slate-700 dark:text-slate-300 font-bold">{asg.shift.name}</strong>
                                        <span className="font-mono text-[10px] text-slate-500 ml-1.5">({asg.shift.start_time?.substring(0, 5)} - {asg.shift.end_time?.substring(0, 5)})</span>
                                        <span className="text-slate-300 mx-1.5">/</span>
                                        <strong>{asg.area?.name || 'N/A'}</strong>
                                        <span className="text-slate-300 mx-1">/</span>
                                        <span>{asg.position?.name || 'N/A'}</span>
                                      </>
                                    ) : (
                                      <span className="text-slate-400 italic">Sin turno registrado</span>
                                    )}
                                  </td>
                                  <td className="px-4 py-1.5 flex items-center justify-between gap-2 h-9">
                                    {/* Print Mode Text */}
                                    <span className="hidden print-text-only text-xs font-bold text-slate-700 dark:text-slate-300">
                                      {formatMonthName(t.paid_month)}
                                    </span>

                                    {/* Interactive Input (no-print) */}
                                    <div className="flex items-center gap-1 w-full print-hidden-input">
                                      <Input
                                        type="month"
                                        value={t.paid_month || ''}
                                        onChange={e => handleUpdateTransportPaidMonth(t.id, e.target.value)}
                                        disabled={isSaving}
                                        className="h-7 text-xs flex-grow py-0 px-2"
                                      />
                                      {isSaving ? (
                                        <Loader2 className="w-3.5 h-3.5 animate-spin text-slate-400" />
                                      ) : t.paid_month ? (
                                        <Check className="w-3.5 h-3.5 text-emerald-500" />
                                      ) : null}
                                    </div>
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}

                  {/* 6. Tablas de Bonos OT Separadas: Stall y Derrame */}
                  {[
                    {
                      key: 'stall',
                      title: 'Detalle de Bonos Stall',
                      bonuses: person.stallBonuses,
                      count: person.stallCount,
                      total: person.stallTotal,
                      otString: person.stallOtString,
                      borderClass: 'border-cyan-500',
                      badgeClass: 'bg-cyan-100 text-cyan-800 dark:bg-cyan-950/40 dark:text-cyan-300',
                      btnClass: 'border-cyan-300 dark:border-cyan-700 text-cyan-800 dark:text-cyan-200 hover:bg-cyan-50 dark:hover:bg-cyan-950/20',
                      iconColor: 'text-cyan-600',
                      totalColor: 'text-cyan-600 dark:text-cyan-400',
                      rowSelectedClass: 'bg-cyan-50/20 dark:bg-cyan-950/5',
                      checkboxColor: 'text-cyan-600',
                    },
                    {
                      key: 'derrame',
                      title: 'Detalle de Bonos Derrame',
                      bonuses: person.derrameBonuses,
                      count: person.derrameCount,
                      total: person.derrameTotal,
                      otString: person.derrameOtString,
                      borderClass: 'border-purple-500',
                      badgeClass: 'bg-purple-100 text-purple-800 dark:bg-purple-950/40 dark:text-purple-300',
                      btnClass: 'border-purple-300 dark:border-purple-700 text-purple-800 dark:text-purple-200 hover:bg-purple-50 dark:hover:bg-purple-950/20',
                      iconColor: 'text-purple-600',
                      totalColor: 'text-purple-600 dark:text-purple-400',
                      rowSelectedClass: 'bg-purple-50/20 dark:bg-purple-950/5',
                      checkboxColor: 'text-purple-600',
                    }
                  ].map((section) => section.count > 0 && (
                    <div key={section.key} className="mt-6 space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <h3 className={cn("text-xs font-black text-slate-900 dark:text-slate-200 uppercase tracking-wider border-l-2 pl-2", section.borderClass)}>
                            {section.title}
                          </h3>
                          <span className={cn("text-[10px] font-bold px-2 py-0.5 rounded-full", section.badgeClass)}>
                            {section.count} OTs
                          </span>
                        </div>
                        <div className="flex items-center gap-2 no-print">
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => copyToClipboard(formatCurrency(section.total), `Monto copiado: ${formatCurrency(section.total)}`)}
                            className={cn("h-7 px-2 text-[10px] font-bold", section.btnClass)}
                            title={`Copiar monto total de ${section.title}`}
                          >
                            <Copy className={cn("w-3 h-3 mr-1", section.iconColor)} />
                            Copiar Monto
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => copyToClipboard(section.otString, `OTs copiadas: ${section.otString}`)}
                            className={cn("h-7 px-2 text-[10px] font-bold", section.btnClass)}
                            title={`Copiar listado de OTs de ${section.title}`}
                          >
                            <Copy className={cn("w-3 h-3 mr-1", section.iconColor)} />
                            Copiar OTs
                          </Button>
                          <span className="text-[11px] text-slate-500 font-medium ml-1">
                            Total: <strong className={cn("font-bold", section.totalColor)}>{formatCurrency(section.total)}</strong>
                          </span>
                        </div>
                      </div>
                      <div className="border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden bg-white dark:bg-slate-950">
                        <table className="w-full text-left border-collapse">
                          <thead>
                            <tr className="bg-slate-50 dark:bg-slate-900 text-[10px] uppercase font-bold text-slate-500 border-b border-slate-200 dark:border-slate-800">
                              <th className="px-3 py-2 w-[40px] text-center no-print border-r border-slate-200 dark:border-slate-800">
                                <input
                                  type="checkbox"
                                  checked={section.bonuses.length > 0 && section.bonuses.every((b: any) => (selectedBonuses[person.id] || []).includes(b.id))}
                                  onChange={() => {
                                    const sectionIds = section.bonuses.map((b: any) => b.id);
                                    setSelectedBonuses(prev => {
                                      const current = prev[person.id] || [];
                                      const allSelected = sectionIds.every((id: string) => current.includes(id));
                                      const updated = allSelected
                                        ? current.filter((id: string) => !sectionIds.includes(id))
                                        : Array.from(new Set([...current, ...sectionIds]));
                                      return { ...prev, [person.id]: updated };
                                    });
                                  }}
                                  className={cn("rounded border-slate-350 focus:ring-0 cursor-pointer h-3.5 w-3.5", section.checkboxColor)}
                                />
                              </th>
                              <th className="px-4 py-2 border-r border-slate-200 dark:border-slate-800">Fecha</th>
                              <th className="px-4 py-2 border-r border-slate-200 dark:border-slate-800">N° OT</th>
                              <th className="px-4 py-2 border-r border-slate-200 dark:border-slate-800">Detalle / Actividad / Cliente</th>
                              <th className="px-4 py-2 text-right border-r border-slate-200 dark:border-slate-800">Monto</th>
                              <th className="px-4 py-2 w-[180px]">Mes de Pago</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100 dark:divide-slate-900 text-xs">
                            {section.bonuses.map((b: any) => {
                              const isSaving = savingRows[b.id];
                              const isSelected = (selectedBonuses[person.id] || []).includes(b.id);

                              return (
                                <tr key={b.id} className={cn(
                                  "hover:bg-slate-50/50 dark:hover:bg-slate-900/10 transition-colors",
                                  isSelected && section.rowSelectedClass
                                )}>
                                  <td className="px-3 py-2 text-center no-print border-r border-slate-100 dark:border-slate-900">
                                    <input
                                      type="checkbox"
                                      checked={isSelected}
                                      onChange={() => toggleBonusSelection(person.id, b.id)}
                                      disabled={isSaving}
                                      className={cn("rounded border-slate-350 focus:ring-0 cursor-pointer h-3.5 w-3.5", section.checkboxColor)}
                                    />
                                  </td>
                                  <td className="px-4 py-2 font-medium capitalize border-r border-slate-100 dark:border-slate-900 whitespace-nowrap">
                                    {format(parseISO(b.date), "eeee dd/MM/yyyy", { locale: es })}
                                  </td>
                                  <td className="px-4 py-2 font-mono font-bold text-slate-800 dark:text-slate-100 border-r border-slate-100 dark:border-slate-900 whitespace-nowrap">
                                    {b.ot_number ? (
                                      <span className="px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-900 dark:text-slate-200">
                                        OT: {b.ot_number}
                                      </span>
                                    ) : (
                                      <span className="text-slate-400 italic">Sin OT</span>
                                    )}
                                  </td>
                                  <td className="px-4 py-2 text-slate-700 dark:text-slate-300 border-r border-slate-100 dark:border-slate-900">
                                    {b.observations || b.reason || '-'}
                                  </td>
                                  <td className={cn("px-4 py-2 text-right font-mono font-bold border-r border-slate-100 dark:border-slate-900 whitespace-nowrap", section.totalColor)}>
                                    {formatCurrency(b.amount)}
                                  </td>
                                  <td className="px-4 py-1.5 border-r border-slate-100 dark:border-slate-900">
                                    <span className="hidden print-text-only text-xs font-bold text-slate-700 dark:text-slate-300">
                                      {formatMonthName(b.paid_month)}
                                    </span>
                                    <div className="flex items-center gap-1 w-full print-hidden-input">
                                      <Input
                                        type="month"
                                        value={b.paid_month || ''}
                                        onChange={e => handleUpdateSpecialBonusPaidMonth(b.id, e.target.value)}
                                        disabled={isSaving}
                                        className="h-7 text-xs flex-grow py-0 px-2"
                                      />
                                      {isSaving ? (
                                        <Loader2 className="w-3.5 h-3.5 animate-spin text-slate-400" />
                                      ) : b.paid_month ? (
                                        <Check className="w-3.5 h-3.5 text-emerald-500" />
                                      ) : null}
                                    </div>
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  ))}

                  {/* 7. Tabla de Otros Bonos (Texto Libre) */}
                  {person.otherBonusesCount > 0 && (
                    <div className="mt-6 space-y-2">
                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          <h3 className="text-xs font-black text-slate-900 dark:text-slate-200 uppercase tracking-wider border-l-2 border-teal-500 pl-2">
                            Detalle de Otros Bonos (Texto Libre)
                          </h3>
                          <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-teal-100 text-teal-800 dark:bg-teal-950/40 dark:text-teal-300">
                            {person.otherBonusesCount} reg.
                          </span>
                        </div>
                        <span className="text-[11px] text-slate-500 font-medium no-print">
                          Total: <strong className="text-teal-600 dark:text-teal-400 font-bold">{formatCurrency(person.otherBonusesTotal)}</strong>
                        </span>
                      </div>
                      <div className="border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden bg-white dark:bg-slate-950">
                        <table className="w-full text-left border-collapse">
                          <thead>
                            <tr className="bg-slate-50 dark:bg-slate-900 text-[10px] uppercase font-bold text-slate-500 border-b border-slate-200 dark:border-slate-800">
                              <th className="px-3 py-2 w-[40px] text-center no-print border-r border-slate-200 dark:border-slate-800">
                                <input
                                  type="checkbox"
                                  checked={person.otherBonuses.length > 0 && person.otherBonuses.every((b: any) => (selectedBonuses[person.id] || []).includes(b.id))}
                                  onChange={() => {
                                    const otherIds = person.otherBonuses.map((b: any) => b.id);
                                    setSelectedBonuses(prev => {
                                      const current = prev[person.id] || [];
                                      const allOtherSelected = otherIds.every((id: string) => current.includes(id));
                                      const updated = allOtherSelected
                                        ? current.filter((id: string) => !otherIds.includes(id))
                                        : Array.from(new Set([...current, ...otherIds]));
                                      return { ...prev, [person.id]: updated };
                                    });
                                  }}
                                  className="rounded border-slate-350 focus:ring-0 cursor-pointer h-3.5 w-3.5 text-teal-600"
                                />
                              </th>
                              <th className="px-4 py-2 border-r border-slate-200 dark:border-slate-800">Fecha</th>
                              <th className="px-4 py-2 border-r border-slate-200 dark:border-slate-800">Motivo del Bono</th>
                              <th className="px-4 py-2 text-right border-r border-slate-200 dark:border-slate-800">Monto</th>
                              <th className="px-4 py-2 w-[180px] border-r border-slate-200 dark:border-slate-800">Mes de Pago</th>
                              <th className="px-3 py-2 w-[90px] text-center no-print">Acciones</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100 dark:divide-slate-900 text-xs">
                            {person.otherBonuses.map((b: any) => {
                              const isSaving = savingRows[b.id];
                              const isSelected = (selectedBonuses[person.id] || []).includes(b.id);
                              const isLiquidated = !!b.paid_month;

                              return (
                                <tr key={b.id} className={cn(
                                  "hover:bg-slate-50/50 dark:hover:bg-slate-900/10 transition-colors",
                                  isSelected && "bg-teal-50/20 dark:bg-teal-950/5"
                                )}>
                                  <td className="px-3 py-2 text-center no-print border-r border-slate-100 dark:border-slate-900">
                                    <input
                                      type="checkbox"
                                      checked={isSelected}
                                      onChange={() => toggleBonusSelection(person.id, b.id)}
                                      disabled={isSaving}
                                      className="rounded border-slate-350 focus:ring-0 cursor-pointer h-3.5 w-3.5 text-teal-600"
                                    />
                                  </td>
                                  <td className="px-4 py-2 font-medium capitalize border-r border-slate-100 dark:border-slate-900">
                                    {format(parseISO(b.date), "eeee dd/MM/yyyy", { locale: es })}
                                  </td>
                                  <td className="px-4 py-2 font-semibold text-slate-800 dark:text-slate-200 border-r border-slate-100 dark:border-slate-900">
                                    {b.reason || b.observations || 'Bono Especial'}
                                  </td>
                                  <td className="px-4 py-2 text-right font-mono font-bold text-teal-700 dark:text-teal-400 border-r border-slate-100 dark:border-slate-900">
                                    {formatCurrency(b.amount)}
                                  </td>
                                  <td className="px-4 py-1.5 border-r border-slate-100 dark:border-slate-900">
                                    <span className="hidden print-text-only text-xs font-bold text-slate-700 dark:text-slate-300">
                                      {formatMonthName(b.paid_month)}
                                    </span>
                                    <div className="flex items-center gap-1 w-full print-hidden-input">
                                      <Input
                                        type="month"
                                        value={b.paid_month || ''}
                                        onChange={e => handleUpdateSpecialBonusPaidMonth(b.id, e.target.value)}
                                        disabled={isSaving}
                                        className="h-7 text-xs flex-grow py-0 px-2"
                                      />
                                      {isSaving ? (
                                        <Loader2 className="w-3.5 h-3.5 animate-spin text-slate-400" />
                                      ) : b.paid_month ? (
                                        <Check className="w-3.5 h-3.5 text-emerald-500" />
                                      ) : null}
                                    </div>
                                  </td>
                                  <td className="px-3 py-1.5 text-center no-print">
                                    <div className="flex items-center justify-center gap-1">
                                      <Button
                                        type="button"
                                        variant="ghost"
                                        size="icon"
                                        disabled={isLiquidated || isSaving}
                                        onClick={() => openBonusModal({ ...b, personnel: person })}
                                        title={isLiquidated ? "Liquidado (No se puede editar)" : "Editar bono"}
                                        className="h-7 w-7 text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 disabled:opacity-30"
                                      >
                                        <Pencil className="h-3.5 w-3.5" />
                                      </Button>
                                      <Button
                                        type="button"
                                        variant="ghost"
                                        size="icon"
                                        disabled={isLiquidated || isSaving}
                                        onClick={() => handleDeleteBonus(b.id)}
                                        title={isLiquidated ? "Liquidado (No se puede eliminar)" : "Eliminar bono"}
                                        className="h-7 w-7 text-rose-500 hover:text-rose-700 hover:bg-rose-50 dark:hover:bg-rose-950/30 disabled:opacity-30"
                                      >
                                        <Trash2 className="h-3.5 w-3.5" />
                                      </Button>
                                    </div>
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}

      {/* SPECIAL BONUS MODAL (no-print) */}
      {showBonusModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4 animate-in fade-in duration-200">
          <div className="bg-white dark:bg-slate-900 rounded-xl shadow-2xl border border-slate-200 dark:border-slate-800 w-full max-w-md overflow-hidden animate-in zoom-in-95 duration-150">
            {/* Modal Header */}
            <div className="px-5 py-4 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between bg-slate-50/50 dark:bg-slate-950/20">
              <div className="flex items-center gap-2">
                <div className="p-1.5 bg-teal-50 dark:bg-teal-950/40 rounded-lg text-teal-600 dark:text-teal-400">
                  <Gift className="h-4 w-4" />
                </div>
                <h3 className="font-bold text-base text-slate-800 dark:text-slate-100">
                  {editingBonus ? 'Editar Bono Especial' : 'Registrar Bono Especial'}
                </h3>
              </div>
              <button
                type="button"
                onClick={closeBonusModal}
                className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 transition-colors"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            {/* Modal Body */}
            <div className="p-5 space-y-4">
              {/* Personnel Field */}
              <div className="space-y-1.5">
                <Label className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                  Colaborador <span className="text-rose-500">*</span>
                </Label>
                {editingBonus ? (
                  <div className="p-2.5 bg-slate-50 dark:bg-slate-850 rounded-md border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-800 dark:text-slate-200">
                    {editingBonus.personnel?.first_name} {editingBonus.personnel?.last_name_father} {editingBonus.personnel?.last_name_mother || ''} ({editingBonus.personnel?.rut})
                  </div>
                ) : (
                  <div className="relative">
                    <Input
                      type="text"
                      placeholder="Buscar por nombre o RUT..."
                      value={personnelSearch}
                      onChange={e => handleSearchPersonnel(e.target.value)}
                      className="h-9 text-xs"
                    />
                    {searchingPersonnel && (
                      <Loader2 className="absolute right-2.5 top-2.5 h-4 w-4 animate-spin text-slate-400" />
                    )}

                    {personnelResults.length > 0 && (
                      <div className="absolute top-full left-0 right-0 z-20 mt-1 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg shadow-lg max-h-48 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
                        {personnelResults.map(p => (
                          <div
                            key={p.id}
                            onClick={() => {
                              setSelectedPersonnel(p);
                              setBonusForm(prev => ({ ...prev, personnel_id: p.id }));
                              setPersonnelSearch(`${p.first_name} ${p.last_name_father} ${p.last_name_mother || ''} (${p.rut})`);
                              setPersonnelResults([]);
                            }}
                            className="p-2.5 text-xs hover:bg-slate-50 dark:hover:bg-slate-800/60 cursor-pointer flex flex-col"
                          >
                            <span className="font-bold text-slate-800 dark:text-slate-200 uppercase">
                              {p.first_name} {p.last_name_father} {p.last_name_mother || ''}
                            </span>
                            <span className="text-[10px] text-slate-500 font-mono">
                              RUT: {p.rut} {p.company?.name ? `• ${p.company.name}` : ''}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}

                    {selectedPersonnel && !personnelResults.length && (
                      <p className="text-[11px] text-emerald-600 dark:text-emerald-400 mt-1 font-medium">
                        ✓ Seleccionado: {selectedPersonnel.first_name} {selectedPersonnel.last_name_father}
                      </p>
                    )}
                  </div>
                )}
              </div>

              {/* Date Field */}
              <div className="space-y-1.5">
                <Label htmlFor="bonus-date" className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                  Fecha del Bono <span className="text-rose-500">*</span>
                </Label>
                <Input
                  id="bonus-date"
                  type="date"
                  value={bonusForm.date}
                  onChange={e => setBonusForm(prev => ({ ...prev, date: e.target.value }))}
                  className="h-9 text-xs"
                />
              </div>

              {/* Reason Field */}
              <div className="space-y-1.5">
                <Label htmlFor="bonus-reason" className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                  Motivo del Bono <span className="text-rose-500">*</span>
                </Label>
                <Input
                  id="bonus-reason"
                  type="text"
                  placeholder="Ej: Trabajo adicional montaje, bono cumplimiento, etc."
                  value={bonusForm.reason}
                  onChange={e => setBonusForm(prev => ({ ...prev, reason: e.target.value }))}
                  className="h-9 text-xs"
                  required
                />
              </div>

              {/* Amount Field */}
              <div className="space-y-1.5">
                <Label htmlFor="bonus-amount" className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                  Monto en CLP ($) <span className="text-rose-500">*</span>
                </Label>
                <div className="relative">
                  <span className="absolute left-3 top-2 text-xs font-bold text-slate-400">$</span>
                  <Input
                    id="bonus-amount"
                    type="number"
                    min="1"
                    placeholder="50000"
                    value={bonusForm.amount}
                    onChange={e => setBonusForm(prev => ({ ...prev, amount: e.target.value }))}
                    className="h-9 text-xs pl-7 font-mono"
                    required
                  />
                </div>
                {bonusForm.amount && !isNaN(parseInt(bonusForm.amount, 10)) && (
                  <p className="text-[11px] text-slate-500 font-mono">
                    = {formatCurrency(parseInt(bonusForm.amount, 10))}
                  </p>
                )}
              </div>
            </div>

            {/* Modal Footer */}
            <div className="px-5 py-3.5 bg-slate-50 dark:bg-slate-950/40 border-t border-slate-100 dark:border-slate-800 flex items-center justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={closeBonusModal}
                disabled={savingBonus}
                className="h-8 text-xs"
              >
                Cancelar
              </Button>
              <Button
                type="button"
                size="sm"
                onClick={handleSaveBonus}
                disabled={savingBonus}
                className="h-8 text-xs bg-teal-600 hover:bg-teal-700 text-white font-semibold"
              >
                {savingBonus ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin mr-1.5" />
                    Guardando...
                  </>
                ) : (
                  <>
                    <Check className="h-3.5 w-3.5 mr-1.5" />
                    {editingBonus ? 'Guardar Cambios' : 'Registrar Bono'}
                  </>
                )}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
