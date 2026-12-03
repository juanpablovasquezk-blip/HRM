export type TardinessAttributionCategory =
  | 'attributable_no_transport_required'
  | 'attributable_own_transport'
  | 'attributable_driver'
  | 'justified_uber'
  | 'justified_contracted'
  | 'justified_colleague_pickup'
  | 'pending_review';

export interface TransportRequestForAttribution {
  id?: string | null;
  assignment_id?: string | null;
  personnel_id?: string | null;
  type?: string | null;
  transport_type?: string | null;
  status?: string | null;
  observations?: string | null;
}

export interface TardinessAttributionResult {
  category: TardinessAttributionCategory;
  /** 'attributable' | 'transport_justified' | 'pending' */
  decision: 'attributable' | 'transport_justified' | 'pending';
  /** Short executive label for transport modality */
  modalityLabel: string;
  /** Short executive label for responsibility / validation status */
  statusLabel: string;
}

/**
 * Resolves tardiness responsibility according to approved Minerquim operational rules (A-G):
 * A. Shift does not require transport -> attributable to worker.
 * B. Own transport (PROPIO, including transport bonus) -> attributable to worker.
 * C. Uber requested by Minerquim -> automatically justified by company transport.
 * D. Contracted transport by Minerquim -> automatically justified by company transport.
 * E. Picked up by colleague coordinated by Minerquim (COLEGA) -> passenger automatically justified.
 * F. Driver picking up colleagues (PROPIO + "Recogida a ...") -> attributable to driver.
 * G. Unknown modality / insufficient evidence -> pending review.
 */
export function resolveTardinessTransportAttribution(params: {
  shiftRequiresTransport?: boolean | null;
  personnelRequiresTransport?: boolean | null;
  transportRequests: TransportRequestForAttribution[];
  isDriverInColleaguePickups?: boolean;
  /** Existing manual/admin override on attendance_records */
  existingIncidentType?: string | null;
  existingIncidentStatus?: string | null;
  existingAutoComment?: string | null;
  existingIncidentNotes?: string | null;
}): TardinessAttributionResult {
  // Preserve explicit manual/admin override when already resolved
  if (
    params.existingAutoComment === 'ATRASO JUSTIFICADO POR TRANSPORTE' ||
    params.existingIncidentType === 'transport_delay'
  ) {
    return {
      category: 'justified_contracted',
      decision: 'transport_justified',
      modalityLabel: 'Transporte coordinado por Minerquim',
      statusLabel: params.existingIncidentNotes?.trim() || 'Justificado por transporte',
    };
  }
  if (params.existingAutoComment === 'ATRASO JUSTIFICADO POR OTRO MOTIVO') {
    return {
      category: 'justified_contracted',
      decision: 'transport_justified',
      modalityLabel: 'Justificación administrativa',
      statusLabel: params.existingIncidentNotes?.trim() || 'Justificado otro motivo',
    };
  }
  if (params.existingAutoComment === 'ATRASO VALIDADO ATRIBUIBLE' && params.existingIncidentStatus === 'admin_resolved') {
    return {
      category: 'attributable_own_transport',
      decision: 'attributable',
      modalityLabel: 'Validado manualmente',
      statusLabel: params.existingIncidentNotes?.trim() || 'Atribuible al trabajador (validado)',
    };
  }

  // Rule A: Shift does not require transport
  if (params.shiftRequiresTransport === false) {
    return {
      category: 'attributable_no_transport_required',
      decision: 'attributable',
      modalityLabel: 'Turno sin transporte requerido',
      statusLabel: 'Atribuible al trabajador',
    };
  }

  const entryRequests = (params.transportRequests || []).filter((tr) => {
    const t = String(tr.type || 'ENTRADA').toUpperCase().trim();
    const st = String(tr.status || '').toUpperCase().trim();
    return (t === 'ENTRADA' || t === 'INGRESO') && st !== 'CANCELADO';
  });

  // Rule F: Driver picking up colleagues
  const hasPickupObs = entryRequests.some(
    (tr) =>
      String(tr.transport_type || '').toUpperCase().trim() === 'PROPIO' &&
      /^recogida\s+a\b/i.test(String(tr.observations || '').trim())
  );
  if (hasPickupObs || params.isDriverInColleaguePickups) {
    return {
      category: 'attributable_driver',
      decision: 'attributable',
      modalityLabel: 'Conductor (recogida de compañeros)',
      statusLabel: 'Atribuible al conductor',
    };
  }

  // Rule E: Passenger picked up by colleague coordinated by Minerquim
  const colleagueReq = entryRequests.find(
    (tr) => String(tr.transport_type || '').toUpperCase().trim() === 'COLEGA'
  );
  if (colleagueReq) {
    const driverMatch = String(colleagueReq.observations || '').match(/Pasa a buscar:\s*([^|]+)/i);
    const driverName = driverMatch ? driverMatch[1].trim() : null;
    return {
      category: 'justified_colleague_pickup',
      decision: 'transport_justified',
      modalityLabel: driverName ? `Recogida por colega (${driverName})` : 'Recogida por colega',
      statusLabel: 'Justificado automáticamente por transporte',
    };
  }

  // Rule C & D: Uber or contracted transport requested by Minerquim
  const providerReq = entryRequests.find((tr) => {
    const tt = String(tr.transport_type || '').toUpperCase().trim();
    return tt === 'OTRO_PROVEEDOR' || tt === 'EMPRESA';
  });
  if (providerReq) {
    const obs = String(providerReq.observations || '');
    const isUber = /uber/i.test(obs);
    if (isUber) {
      return {
        category: 'justified_uber',
        decision: 'transport_justified',
        modalityLabel: 'Uber solicitado por Minerquim',
        statusLabel: 'Justificado automáticamente por transporte',
      };
    }
    const provMatch = obs.match(/Proveedor:\s*([^|]+)/i);
    const provName = provMatch ? provMatch[1].trim() : 'Transporte contratado';
    return {
      category: 'justified_contracted',
      decision: 'transport_justified',
      modalityLabel: `Transporte contratado (${provName})`,
      statusLabel: 'Justificado automáticamente por transporte',
    };
  }

  // Rule B: Own transport (PROPIO)
  const ownReq = entryRequests.find(
    (tr) => String(tr.transport_type || '').toUpperCase().trim() === 'PROPIO'
  );
  if (ownReq) {
    return {
      category: 'attributable_own_transport',
      decision: 'attributable',
      modalityLabel: 'Transporte propio',
      statusLabel: 'Atribuible al trabajador',
    };
  }

  // Rule G: Pending REQUERIDO or unknown / insufficient records when shift requires transport
  if (params.shiftRequiresTransport === true) {
    return {
      category: 'pending_review',
      decision: 'pending',
      modalityLabel: 'Modalidad por confirmar',
      statusLabel: 'Pendiente de revisión',
    };
  }

  // Fallback when shiftRequiresTransport is null/undefined
  if (params.personnelRequiresTransport === false) {
    return {
      category: 'attributable_own_transport',
      decision: 'attributable',
      modalityLabel: 'Transporte propio / Sin requerimiento',
      statusLabel: 'Atribuible al trabajador',
    };
  }

  return {
    category: 'pending_review',
    decision: 'pending',
    modalityLabel: 'Antecedentes insuficientes',
    statusLabel: 'Pendiente de revisión',
  };
}
