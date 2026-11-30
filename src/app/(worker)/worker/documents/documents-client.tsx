'use client';

import React, { useState } from 'react';
import { 
  FileText, 
  Upload, 
  CheckCircle2, 
  AlertCircle, 
  Clock, 
  XCircle,
  ExternalLink,
  ChevronRight
} from 'lucide-react';
import { Button, buttonVariants } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { 
  Dialog, 
  DialogContent, 
  DialogHeader, 
  DialogTitle, 
  DialogDescription,
  DialogFooter
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Document, DocumentDefinition } from '@/types/database';
import { uploadDocumentRecord } from '../../actions';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';
import { calculateDynamicExpiration, calculateIntervalExpiration } from '@/lib/utils/document-calc';
import { format, parseISO } from 'date-fns';
import { es } from 'date-fns/locale';

import { createClient } from '@/lib/supabase/client';
import DocumentCapture from '@/components/onboarding/document-capture';
import { compileFrontBackPdf, compileSingleCardPdf } from '@/lib/documents/pdf-compiler';
import { labelSelfie } from '@/lib/documents/selfie-labeler';

import { DatePickerField } from '@/components/ui/date-picker-field';
import { privateFileHref } from '@/lib/storage/signed-url-core';

interface WorkerDocumentsClientProps {
  definitions: DocumentDefinition[];
  existingDocuments: Document[];
  userId: string;
  personnel: any;
  initialDefinitionId?: string;
  renderMode?: 'full' | 'dialog_only' | 'list_only';
  todayStr?: string;
}

const getCaptureType = (defName: string): 'card' | 'vertical_card' | 'selfie' | 'pdf' => {
  const name = defName.toLowerCase();
  if (name.includes('pcp') || name.includes('tica')) {
    return 'vertical_card';
  }
  if (
    name.includes('cedula') ||
    name.includes('cédula') ||
    name.includes('licencia') ||
    name.includes('credencial') ||
    name.includes('carnet') ||
    name.includes('tarjeta')
  ) {
    return 'card';
  }
  if (name.includes('foto') || name.includes('selfie') || name.includes('rostro')) {
    return 'selfie';
  }
  return 'pdf';
};

const isSingleCard = (defName: string): boolean => {
  const name = defName.toLowerCase();
  return name.includes('pcp') || name.includes('tica');
};

const base64ToFile = (base64String: string, filename: string): File => {
  const arr = base64String.split(',');
  const mime = arr[0].match(/:(.*?);/)?.[1] || '';
  const bstr = atob(arr[1]);
  let n = bstr.length;
  const u8arr = new Uint8Array(n);
  while (n--) {
    u8arr[n] = bstr.charCodeAt(n);
  }
  return new File([u8arr], filename, { type: mime });
};

export default function WorkerDocumentsClient({
  definitions,
  existingDocuments,
  userId,
  personnel,
  initialDefinitionId,
  renderMode = 'full',
  todayStr,
}: WorkerDocumentsClientProps) {
  const effectiveTodayStr = todayStr || new Date().toISOString().split('T')[0];

  const resolveStatusForDef = (defId: string) => {
    const def = definitions.find(d => d.id === defId);
    const doc = existingDocuments.find(d =>
      d.definition_id === defId ||
      (def && (d.type || '').toLowerCase().trim() === (def.name || '').toLowerCase().trim())
    );
    if (!doc) {
      return { label: 'Faltante', color: 'bg-red-50 text-red-700', icon: AlertCircle, status: 'MISSING' as const, doc: null };
    }
    if (doc.status === 'REJECTED') {
      return { label: 'Rechazado', color: 'bg-red-50 text-red-700', icon: XCircle, status: 'REJECTED' as const, doc };
    }
    if (doc.expiration_date && doc.expiration_date < effectiveTodayStr) {
      return { label: 'Vencido', color: 'bg-orange-50 text-orange-700', icon: AlertCircle, status: 'EXPIRED' as const, doc };
    }
    if (doc.status === 'APPROVED') {
      return { label: 'Aprobado', color: 'bg-emerald-50 text-emerald-700', icon: CheckCircle2, status: 'APPROVED' as const, doc };
    }
    return { label: 'En revisión', color: 'bg-amber-50 text-amber-700', icon: Clock, status: 'PENDING' as const, doc };
  };

  const initialTargetDef = initialDefinitionId
    ? definitions.find(d => d.id === initialDefinitionId) || null
    : null;
  const initialTargetStatus = initialTargetDef ? resolveStatusForDef(initialTargetDef.id) : null;
  const shouldOpenUploadInitially = Boolean(
    renderMode !== 'list_only' &&
      initialTargetDef &&
      initialTargetStatus &&
      (initialTargetStatus.status === 'MISSING' ||
        initialTargetStatus.status === 'EXPIRED' ||
        initialTargetStatus.status === 'REJECTED')
  );
  const shouldOpenDetailInitially = Boolean(
    renderMode !== 'list_only' &&
      initialTargetDef &&
      initialTargetStatus &&
      (initialTargetStatus.status === 'PENDING' || initialTargetStatus.status === 'APPROVED')
  );

  const [uploadingId, setUploadingId] = useState<string | null>(null);
  const [isDialogOpen, setIsDialogOpen] = useState(shouldOpenUploadInitially);
  const [selectedDef, setSelectedDef] = useState<DocumentDefinition | null>(
    shouldOpenUploadInitially ? initialTargetDef : null
  );
  const [selectedExistingDoc, setSelectedExistingDoc] = useState<Document | null>(
    shouldOpenUploadInitially ? (initialTargetStatus?.doc || null) : null
  );
  const [selectedExistingStatus, setSelectedExistingStatus] = useState<string | null>(
    shouldOpenUploadInitially ? (initialTargetStatus?.status || null) : null
  );
  const [isDetailOpen, setIsDetailOpen] = useState(shouldOpenDetailInitially);
  const [detailDef, setDetailDef] = useState<DocumentDefinition | null>(
    shouldOpenDetailInitially ? initialTargetDef : null
  );
  const [detailDoc, setDetailDoc] = useState<Document | null>(
    shouldOpenDetailInitially ? (initialTargetStatus?.doc || null) : null
  );
  const [expiryDate, setExpiryDate] = useState<string>('');
  const [docNumber, setDocNumber] = useState<string>('');
  const [capturedValue, setCapturedValue] = useState<string | null>(null);
  const [capturedFront, setCapturedFront] = useState<string | null>(null);
  const [capturedBack, setCapturedBack] = useState<string | null>(null);

  const getDocStatus = (defId: string) => resolveStatusForDef(defId);

  const handleOpenUpload = (def: DocumentDefinition) => {
    const st = resolveStatusForDef(def.id);
    setSelectedDef(def);
    setSelectedExistingDoc(st.doc || null);
    setSelectedExistingStatus(st.status);
    setExpiryDate('');
    setDocNumber('');
    setCapturedValue(null);
    setCapturedFront(null);
    setCapturedBack(null);
    setIsDialogOpen(true);
  };

  const handleOpenDetail = (def: DocumentDefinition, doc: Document | null) => {
    setDetailDef(def);
    setDetailDoc(doc);
    setIsDetailOpen(true);
  };

  const processUpload = async () => {
    if (!selectedDef) return;

    const captureType = getCaptureType(selectedDef.name);
    const isSingle = isSingleCard(selectedDef.name);

    if (captureType === 'card' && !isSingle) {
      if (!capturedFront || !capturedBack) {
        toast.error('Por favor, captura ambas partes (delantera y trasera)');
        return;
      }
    } else {
      if (!capturedValue) {
        toast.error('Selecciona o toma una foto del documento');
        return;
      }
    }

    if (selectedDef.requires_expiration && !selectedDef.depends_on_definition_id && !expiryDate) {
      toast.error('La fecha de vencimiento es obligatoria');
      return;
    }

    const isTicaOrPcp = selectedDef.name.toLowerCase().includes('tica') || selectedDef.name.toLowerCase().includes('pcp');
    if (isTicaOrPcp && (!docNumber || docNumber.trim() === '')) {
      toast.error('El número de credencial es obligatorio');
      return;
    }

    setUploadingId(selectedDef.id);
    const loadingToast = toast.loading('Subiendo documento...');

    try {
      let base64Data: string;

      if (captureType === 'card' || captureType === 'vertical_card') {
        const fullName = `${personnel.first_name} ${personnel.last_name_father} ${personnel.last_name_mother || ''}`.trim();
        const formattedExp = expiryDate ? new Date(expiryDate + 'T12:00:00').toLocaleDateString('es-CL', { day: '2-digit', month: 'long', year: 'numeric' }) : undefined;

        if (isSingle) {
          base64Data = await compileSingleCardPdf(capturedValue!, {
            workerFullName: fullName,
            rut: personnel.rut,
            docTitle: selectedDef.name,
            docNumber: docNumber || undefined,
            expirationDate: formattedExp,
          });
        } else {
          base64Data = await compileFrontBackPdf(capturedFront!, capturedBack!, {
            workerFullName: fullName,
            rut: personnel.rut,
            docTitle: selectedDef.name,
            expirationDate: formattedExp,
          });
        }
      } else {
        base64Data = capturedValue!;
      }

      // Label selfie/photo with name and RUT
      const docNameLower = selectedDef.name.toLowerCase();
      if (captureType === 'selfie' || docNameLower.includes('foto con fondo blanco') || docNameLower === 'foto de perfil') {
        const fullName = `${personnel.first_name} ${personnel.last_name_father} ${personnel.last_name_mother || ''}`;
        base64Data = await labelSelfie(base64Data, fullName, personnel.rut || '');
      }

      // Save Database Record & Upload to Storage via Server Action
      const res = await uploadDocumentRecord({
        definition_id: selectedDef.id,
        base64Data: base64Data,
        type: selectedDef.name,
        number: docNumber,
        expiration_date: expiryDate || null,
        status: 'PENDING'
      });

      if (res.success) {
        toast.success('¡Documento subido!', { id: loadingToast });
        setIsDialogOpen(false);
        window.location.reload();
      } else {
        toast.error(res.error || 'Error al guardar', { id: loadingToast });
      }
    } catch (error: any) {
      toast.error(error.message || 'Error en la subida', { id: loadingToast });
    } finally {
      setUploadingId(null);
    }
  };

  return (
    <div className={renderMode === 'dialog_only' ? '' : 'p-6 space-y-6 max-w-lg mx-auto'}>
      {renderMode !== 'dialog_only' && (
        <>
          <div className="space-y-1">
            <h2 className="text-2xl font-black text-slate-900 leading-tight">Mis Documentos 📄</h2>
            <p className="text-slate-500 font-medium text-sm">Gestiona tus documentos requeridos por la empresa</p>
          </div>

          <div className="space-y-4">
        {definitions.map((def) => {
          const status = getDocStatus(def.id);
          const StatusIcon = status.icon;
          const doc = existingDocuments.find(d => 
            d.definition_id === def.id || 
            (d.type || '').toLowerCase().trim() === (def.name || '').toLowerCase().trim()
          );

          return (
            <Card key={def.id} className="overflow-hidden border-none shadow-lg shadow-slate-200/50 rounded-3xl">
              <CardContent className="p-5">
                <div className="flex items-start justify-between gap-4">
                  <div className="flex items-start gap-3">
                    <div className={`h-10 w-10 rounded-xl flex items-center justify-center shrink-0 ${def.is_mandatory ? 'bg-orange-50 text-orange-600' : 'bg-slate-50 text-slate-500'}`}>
                      <FileText className="h-5 w-5" />
                    </div>
                    <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 mb-0.5">
                      <p className="font-bold text-slate-900 truncate">{def.name}</p>
                      {def.is_mandatory && status.status === 'MISSING' && (
                        <Badge variant="outline" className="bg-red-50 text-red-700 border-red-100 text-[10px] font-bold uppercase py-0">Obligatorio</Badge>
                      )}
                    </div>
                    <p className="text-xs text-slate-500 line-clamp-1">{def.description || 'Sin descripción'}</p>
                    
                    {/* Expiration Display */}
                    {def.requires_expiration && (
                      <div className={cn(
                        "mt-2 p-2 rounded-lg border",
                        def.depends_on_definition_id ? "bg-indigo-50 border-indigo-100/50" : "bg-slate-50 border-slate-200"
                      )}>
                        <p className={cn(
                          "text-[10px] font-bold uppercase mb-1",
                          def.depends_on_definition_id ? "text-indigo-400" : "text-slate-400"
                        )}>
                          {(() => {
                            const defNameLower = (def.name || '').toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
                            const pcpDef = definitions.find((d: any) => (d.name || '').toLowerCase().includes('pcp'));
                            const ticaDef = definitions.find((d: any) => (d.name || '').toLowerCase().includes('tica'));
                            let targetAnchorDefId = def.depends_on_definition_id;
                            if (defNameLower.includes('hoja de vida') && pcpDef) {
                              targetAnchorDefId = pcpDef.id;
                            } else if (defNameLower.includes('antecedentes') && ticaDef) {
                              targetAnchorDefId = ticaDef.id;
                            }

                            if (targetAnchorDefId) {
                              const anchorDef = definitions.find(d => d.id === targetAnchorDefId);
                              const hasAnchor = existingDocuments.some(d => 
                                d.definition_id === targetAnchorDefId ||
                                (anchorDef && (d.type || '').toLowerCase().trim() === (anchorDef.name || '').toLowerCase().trim())
                              );
                              return hasAnchor ? `Vencimiento Anclado a ${anchorDef?.name}` : 'Vencimiento por Ciclo (6 meses)';
                            }
                            return 'Fecha de Vencimiento';
                          })()}
                        </p>
                        
                        {(() => {
                          // Calculation Logic for dependencies
                          const defNameLower = (def.name || '').toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
                          const pcpDef = definitions.find((d: any) => (d.name || '').toLowerCase().includes('pcp'));
                          const ticaDef = definitions.find((d: any) => (d.name || '').toLowerCase().includes('tica'));
                          let targetAnchorDefId = def.depends_on_definition_id;
                          if (defNameLower.includes('hoja de vida') && pcpDef) {
                            targetAnchorDefId = pcpDef.id;
                          } else if (defNameLower.includes('antecedentes') && ticaDef) {
                            targetAnchorDefId = ticaDef.id;
                          }

                          if (targetAnchorDefId) {
                            const anchorDef = definitions.find(d => d.id === targetAnchorDefId);
                            const anchorDoc = existingDocuments.find(d => 
                              d.definition_id === targetAnchorDefId ||
                              (anchorDef && (d.type || '').toLowerCase().trim() === (anchorDef.name || '').toLowerCase().trim())
                            );
                            if (anchorDoc?.expiration_date) {
                              const calcDate = calculateDynamicExpiration(
                                parseISO(anchorDoc.expiration_date),
                                def.cycle_months || 6,
                                def.anchor_days_offset || 30
                              );
                              return (
                                <p className="text-xs text-indigo-700 font-bold">
                                  {format(calcDate, "dd 'de' MMMM, yyyy", { locale: es })}
                                </p>
                              );
                            }
                          }

                          // Prioritize manual expiration date if already uploaded and present (for non-dependent docs)
                          if (doc?.expiration_date) {
                            return (
                              <p className={cn("text-xs font-bold", def.depends_on_definition_id ? "text-indigo-700" : "text-slate-700")}>
                                {format(parseISO(doc.expiration_date), "dd 'de' MMMM, yyyy", { locale: es })}
                              </p>
                            );
                          }

                          // Fallback for non-dependent or interval-based
                          if (doc?.uploaded_at && def.cycle_months) {
                            const calcDate = calculateIntervalExpiration(parseISO(doc.uploaded_at), def.cycle_months);
                            return (
                              <div className="space-y-0.5">
                                <p className="text-xs text-slate-700 font-bold">
                                  {format(calcDate, "dd 'de' MMMM, yyyy", { locale: es })}
                                </p>
                                <p className="text-[9px] text-slate-500 italic">Basado en última subida ({format(parseISO(doc.uploaded_at), "dd/MM/yy")})</p>
                              </div>
                            );
                          }

                          return <p className="text-xs text-slate-400 italic">Se mostrará al subir el documento</p>;
                        })()}
                      </div>
                    )}
                  </div>
                  </div>
                </div>

                <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
                  <div className={`flex items-center gap-1.5 px-3 py-1.5 rounded-full ${status.color} text-[10px] font-black uppercase tracking-wider shrink-0 whitespace-nowrap`}>
                    <StatusIcon className="h-3 w-3 shrink-0" />
                    {status.label}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    {doc && (
                      <a 
                        href={privateFileHref('personnel_document', doc.id)} 
                        target="_blank" 
                        rel="noopener noreferrer"
                        className={cn(
                          buttonVariants({ variant: "outline", size: "icon-sm" }),
                          "h-9 w-9 rounded-xl border-slate-200 text-slate-600 flex items-center justify-center"
                        )}
                      >
                        <ExternalLink className="h-4 w-4" />
                      </a>
                    )}
                    
                    {status.status === 'PENDING' && doc && (
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() => handleOpenDetail(def, doc)}
                        className="h-9 px-3 rounded-xl font-bold text-xs border-slate-200 text-slate-700"
                      >
                        Detalle
                      </Button>
                    )}

                    <Button 
                      onClick={() => handleOpenUpload(def)} 
                      disabled={uploadingId === def.id}
                      className={`h-9 px-4 rounded-xl font-bold text-xs uppercase tracking-wide gap-2 shadow-sm ${
                        status.status === 'APPROVED' 
                          ? 'bg-slate-100 text-slate-400' 
                          : 'bg-slate-900 text-white hover:bg-slate-800'
                      }`}
                    >
                      {uploadingId === def.id ? 'Subiendo...' : doc ? 'Actualizar' : 'Subir'}
                      {!uploadingId && <Upload className="h-3 w-3" />}
                    </Button>
                  </div>
                </div>

                {doc?.rejection_reason && status.status === 'REJECTED' && (
                  <div className="mt-3 p-3 bg-red-50 border border-red-100 rounded-2xl flex items-start gap-2">
                    <AlertCircle className="h-4 w-4 text-red-500 shrink-0 mt-0.5" />
                    <div className="space-y-0.5">
                      <p className="text-[10px] font-black text-red-800 uppercase tracking-tight">Motivo de rechazo</p>
                      <p className="text-xs text-red-600 italic">"{doc.rejection_reason}"</p>
                    </div>
                  </div>
                )}
              </CardContent>
            </Card>
          );
        })}
      </div>

      <div className="bg-orange-50 p-4 rounded-3xl border border-orange-100 space-y-2">
        <div className="flex items-center gap-2 text-orange-800">
          <AlertCircle className="h-4 w-4" />
          <p className="text-xs font-black uppercase tracking-tight">Información importante</p>
        </div>
        <p className="text-[11px] text-orange-700 leading-relaxed font-medium">
          Asegúrate de que las fotos sean claras y que toda la información sea legible. Los documentos marcados como <strong>obligatorios</strong> son necesarios para tu continuidad operativa.
        </p>
      </div>
        </>
      )}

      {/* Upload / Replacement Dialog */}
      {renderMode !== 'list_only' && (
      <Dialog open={isDialogOpen} onOpenChange={setIsDialogOpen}>
        <DialogContent className={cn(
          "rounded-3xl p-6 overflow-hidden border-none shadow-2xl bg-white transition-all duration-300",
          selectedDef && getCaptureType(selectedDef.name) === 'card' && !isSingleCard(selectedDef.name)
            ? "sm:max-w-[650px] w-full" 
            : "sm:max-w-[400px]"
        )}>
          <DialogHeader className="p-0 mb-6">
            <DialogTitle className="text-xl font-black uppercase tracking-tight flex items-center gap-2">
              <Upload className="h-5 w-5 text-orange-500" />
              {selectedExistingDoc ? `Reemplazar ${selectedDef?.name}` : `Subir ${selectedDef?.name}`}
            </DialogTitle>
            <DialogDescription className="text-slate-400 font-medium">
              {selectedExistingStatus === 'EXPIRED'
                ? 'Tu documento está vencido. Sube una versión vigente para renovarlo.'
                : selectedExistingStatus === 'REJECTED'
                ? 'Tu documento fue rechazado. Corrige lo indicado y súbelo nuevamente.'
                : 'Completa la información para subir tu documento.'}
            </DialogDescription>
          </DialogHeader>

          {selectedExistingStatus === 'REJECTED' && selectedExistingDoc?.rejection_reason && (
            <div className="mb-4 p-3 bg-red-50 border border-red-200 rounded-2xl flex items-start gap-2">
              <AlertCircle className="h-4 w-4 text-red-600 shrink-0 mt-0.5" />
              <div className="space-y-0.5">
                <p className="text-[10px] font-black text-red-800 uppercase">Motivo de rechazo</p>
                <p className="text-xs text-red-700">{selectedExistingDoc.rejection_reason}</p>
              </div>
            </div>
          )}

          {selectedExistingStatus === 'EXPIRED' && selectedExistingDoc?.expiration_date && (
            <div className="mb-4 p-3 bg-orange-50 border border-orange-200 rounded-2xl flex items-start gap-2">
              <AlertCircle className="h-4 w-4 text-orange-600 shrink-0 mt-0.5" />
              <p className="text-xs text-orange-800">
                Documento vencido el <strong>{format(parseISO(selectedExistingDoc.expiration_date), 'dd-MM-yyyy')}</strong>.
              </p>
            </div>
          )}

          <div className="space-y-6">
            {selectedDef && (selectedDef.name.toLowerCase().includes('tica') || selectedDef.name.toLowerCase().includes('pcp')) && (
              <div className="space-y-2">
                <Label htmlFor="doc-number" className="text-xs font-black uppercase text-slate-400 ml-1">
                  Número de Credencial <span className="text-red-500">*</span>
                </Label>
                <Input 
                  id="doc-number"
                  value={docNumber}
                  onChange={(e) => setDocNumber(e.target.value)}
                  placeholder="Ingresa el número de credencial"
                  className="rounded-2xl border-slate-200"
                />
              </div>
            )}

            {selectedDef?.requires_expiration && !selectedDef?.depends_on_definition_id && (
              <div className="space-y-2">
                <Label htmlFor="expiry" className="text-xs font-black uppercase text-slate-400 ml-1">Fecha de Vencimiento</Label>
                <DatePickerField 
                  id="doc-expiry-date" 
                  value={expiryDate}
                  onChange={(val: string) => {
                    console.log('Date changed:', val);
                    setExpiryDate(val);
                  }}
                  minYear={2020}
                  maxYear={2045}
                />
                <p className="text-[10px] text-orange-600 font-bold px-1 italic">Ingresa la fecha que aparece en tu documento físico.</p>
              </div>
            )}

            {selectedDef && (getCaptureType(selectedDef.name) === 'card' || getCaptureType(selectedDef.name) === 'vertical_card') ? (
              isSingleCard(selectedDef.name) ? (
                <DocumentCapture
                  id={selectedDef.id}
                  label="Foto Frontal de la Credencial *"
                  description={`Foto vertical nítida de tu ${selectedDef.name} (TICA / PCP).`}
                  type="vertical_card"
                  value={capturedValue}
                  onChange={setCapturedValue}
                />
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2">
                  <DocumentCapture
                    id={`${selectedDef.id}_front`}
                    label="Parte Delantera *"
                    description="Foto frontal de la cédula/licencia."
                    type="card"
                    value={capturedFront}
                    onChange={setCapturedFront}
                  />
                  <DocumentCapture
                    id={`${selectedDef.id}_back`}
                    label="Parte Trasera *"
                    description="Foto trasera de la cédula/licencia."
                    type="card"
                    value={capturedBack}
                    onChange={setCapturedBack}
                  />
                </div>
              )
            ) : (
              selectedDef && (
                <DocumentCapture
                  id={selectedDef.id}
                  label="Archivo del Documento"
                  description="Selecciona un archivo PDF o toma una foto del documento."
                  type={getCaptureType(selectedDef.name)}
                  value={capturedValue}
                  onChange={setCapturedValue}
                />
              )
            )}
          </div>

          <DialogFooter className="mt-8 gap-2 sm:gap-0 flex-col sm:flex-row">
            <Button variant="ghost" onClick={() => setIsDialogOpen(false)} disabled={uploadingId !== null} className="rounded-2xl font-bold uppercase text-xs">
              Cancelar
            </Button>
            <Button 
              onClick={processUpload} 
              disabled={
                uploadingId !== null || 
                (selectedDef && getCaptureType(selectedDef.name) === 'card' && !isSingleCard(selectedDef.name)
                  ? (!capturedFront || !capturedBack) 
                  : !capturedValue)
              } 
              className="bg-slate-900 hover:bg-slate-800 text-white rounded-2xl px-8 font-black uppercase text-xs tracking-widest flex-1"
            >
              {uploadingId ? 'Subiendo...' : 'Confirmar y Subir'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      )}

      {/* Detail Dialog (In Review / Approved) */}
      {renderMode !== 'list_only' && (
        <Dialog open={isDetailOpen} onOpenChange={setIsDetailOpen}>
          <DialogContent className="rounded-3xl p-6 border-none shadow-2xl bg-white sm:max-w-[420px]">
            <DialogHeader className="p-0 mb-4">
              <DialogTitle className="text-lg font-black uppercase tracking-tight flex items-center gap-2">
                <Clock className="h-5 w-5 text-amber-600" />
                {detailDef?.name}
              </DialogTitle>
              <DialogDescription className="text-slate-500 text-xs">
                Estado actual de tu documento enviado.
              </DialogDescription>
            </DialogHeader>

            <div className="space-y-3 text-sm">
              <div className="rounded-2xl bg-amber-50 border border-amber-200 p-3.5 space-y-1">
                <p className="text-xs font-black uppercase text-amber-900">
                  {detailDoc?.status === 'APPROVED' ? 'Aprobado' : 'En revisión — Esperando validación de RR. HH.'}
                </p>
                {detailDoc?.uploaded_at && (
                  <p className="text-xs text-amber-800">
                    Enviado: {format(parseISO(String(detailDoc.uploaded_at).slice(0, 10)), 'dd-MM-yyyy')}
                  </p>
                )}
                {detailDoc?.expiration_date && (
                  <p className="text-xs text-amber-800">
                    Vencimiento informado: {format(parseISO(detailDoc.expiration_date), 'dd-MM-yyyy')}
                  </p>
                )}
              </div>

              {detailDoc?.file_url && (
                <a
                  href={privateFileHref('personnel_document', detailDoc.id)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={cn(
                    buttonVariants({ variant: 'outline' }),
                    'w-full rounded-2xl gap-2 text-xs font-bold'
                  )}
                >
                  <ExternalLink className="h-4 w-4" />
                  Ver documento enviado
                </a>
              )}
            </div>

            <DialogFooter className="mt-4">
              <Button
                type="button"
                onClick={() => setIsDetailOpen(false)}
                className="w-full rounded-2xl bg-slate-900 text-white font-bold text-xs uppercase"
              >
                Cerrar
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
