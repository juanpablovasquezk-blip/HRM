'use server';

import { createClient } from '@/lib/supabase/server';
import { revalidatePath } from 'next/cache';
import type { Personnel } from '@/types/database';
import { createAdminClient } from '@/lib/supabase/admin';
import { requireActionAuth } from '@/lib/auth/action-guard';
import { markTemporaryPassword } from '@/lib/auth/account-security';
import { deletePersonnelDocumentsAndLetters } from '@/lib/personnel/cleanup-documents';
import { createClient as createSupabaseAdminClient } from '@supabase/supabase-js';
import { sendWhatsAppMessage } from '@/lib/ultramsg';
import { syncDependentDocumentsExpiration } from '@/lib/documents/sync-expiry';
import { triggerWommSync } from '@/lib/womm-sync';
import { addDays, parseISO, format } from 'date-fns';
import { getOperationalPerson, listOperationalPersonnel } from '@/lib/operational/personnel';
import { filterOperationalPersonnel, hasFullPersonnelAccess, withCompany } from './personnel-operational';

function safeRevalidatePath(path: string) {
  try {
    revalidatePath(path);
  } catch (error: any) {
    if (error && error.message && error.message.includes('static generation store')) {
      return;
    }
    throw error;
  }
}

export async function listPersonnel(
  search?: string,
  companyId?: string,
  positionId?: string,
  activeOnly: boolean = true
): Promise<{ data: Personnel[]; error: string | null }> {
  const auth = await requireActionAuth({ permission: 'viewPersonnel' });
  if (!auth.ok) {
    return { data: [], error: auth.error };
  }

  const supabase = await createClient();

  let positionIds: string[] = [];
  if (positionId) {
    // 1. Find the name of the position for this ID
    const { data: posData } = await supabase
      // rls-migrated
      .from('positions')
      .select('name')
      .eq('id', positionId)
      .single();

    if (posData) {
      // 2. Find ALL position IDs that share this same name (across all areas)
      const { data: sharedPositions } = await supabase
        // rls-migrated
        .from('positions')
        .select('id')
        .eq('name', posData.name);

      if (sharedPositions) {
        positionIds = sharedPositions.map(p => p.id);
      }
    }
  }

  if (!hasFullPersonnelAccess(auth.role)) {
    try {
      // rls-migrated: roles operacionales usan proyección get_operational_personnel
      const [rows, { data: companies }] = await Promise.all([
        listOperationalPersonnel(supabase, { onlyActive: activeOnly, companyId }),
        // rls-migrated
        supabase.from('companies').select('id, name'),
      ]);
      const filtered = filterOperationalPersonnel(withCompany(rows, companies || []), {
        status: activeOnly ? 'active' : 'all',
        companyId,
        positionIds,
        search,
      });
      return { data: filtered as unknown as Personnel[], error: null };
    } catch (e: any) {
      return { data: [], error: e?.message || String(e) };
    }
  }

  let query = supabase
    // rls-migrated: ADMIN/HR leen ficha completa
    .from('personnel')
    .select('*, company:companies(name)')
    .order('last_name_father', { ascending: true });

  if (activeOnly) {
    query = query.eq('is_active', true).or('onboarding_status.is.null,onboarding_status.eq.approved');
  }
  if (companyId) {
    query = query.eq('company_id', companyId);
  }
  if (positionIds.length > 0) {
    query = query.in('main_position', positionIds);
  }
  if (search) {
    query = query.or(
      `first_name.ilike.%${search}%,last_name_father.ilike.%${search}%,rut.ilike.%${search}%`
    );
  }

  const { data, error } = await query;

  if (error) return { data: [], error: error.message };
  return { data: data as Personnel[], error: null };
}

export async function getPersonnel(
  id: string
): Promise<{ data: Personnel | null; error: string | null }> {
  const auth = await requireActionAuth({ permission: 'viewPersonnel' });
  if (!auth.ok) {
    return { data: null, error: auth.error };
  }

  const supabase = await createClient();

  if (!hasFullPersonnelAccess(auth.role)) {
    try {
      // rls-migrated: roles operacionales usan proyección get_operational_personnel + consultas separadas
      const person = await getOperationalPerson(supabase, id);
      if (!person) return { data: null, error: 'Not found' };
      const [{ data: company }, { data: docs }] = await Promise.all([
        // rls-migrated
        person.company_id ? supabase.from('companies').select('name').eq('id', person.company_id).maybeSingle() : Promise.resolve({ data: null }),
        // rls-migrated
        supabase.from('documents').select('*').eq('personnel_id', id),
      ]);
      return { data: { ...person, company: company || null, documents: docs || [] } as unknown as Personnel, error: null };
    } catch (e: any) {
      return { data: null, error: e?.message || String(e) };
    }
  }

  const { data, error } = await supabase
    // rls-migrated: ADMIN/HR leen ficha completa
    .from('personnel')
    .select('*, company:companies(name), documents(*)')
    .eq('id', id)
    .single();

  if (error) return { data: null, error: error.message };
  return { data: data as Personnel, error: null };
}

function toUpper(val: any): any {
  if (typeof val === 'string') return val.trim().toUpperCase();
  return val;
}

export async function createPersonnel(
  formData: FormData
): Promise<{ success: boolean; error: string | null }> {
  const auth = await requireActionAuth({ permission: 'managePersonnel' });
  if (!auth.ok) {
    return { success: false, error: auth.error };
  }

  const supabase = await createClient();

  const secondaryPositions = formData.get('secondary_positions') as string;
  const driverLicenses = formData.get('driver_licenses') as string;

  const personnelData = {
    company_id: formData.get('company_id') as string,
    first_name: toUpper(formData.get('first_name')),
    last_name_father: toUpper(formData.get('last_name_father')),
    last_name_mother: toUpper(formData.get('last_name_mother')) || '',
    rut: toUpper(formData.get('rut')),
    email: (formData.get('email') as string)?.trim().toLowerCase() || null,
    birth_date: formData.get('birth_date') as string,
    phone: toUpper(formData.get('phone')) || '',
    corporate_phone: toUpper(formData.get('corporate_phone')) || null,
    main_position: formData.get('main_position') as string,
    secondary_positions: secondaryPositions ? secondaryPositions.split(',').map(s => s.trim()).filter(Boolean) : [],
    driver_licenses: driverLicenses ? driverLicenses.split(',').map(s => s.trim()).filter(Boolean) : [],
    prefers_night: formData.get('prefers_night') === 'true',
    avoids_night: formData.get('avoids_night') === 'true',
    requires_shifts: formData.get('requires_shifts') !== null ? (formData.get('requires_shifts') === 'true' || formData.get('requires_shifts') === 'on') : true,
    fixed_shift_id: (formData.get('fixed_shift_id') as string) || null,
    rotation_pattern: (formData.get('rotation_pattern') as string) || '5x2',
    hire_date: (formData.get('hire_date') as string) || null,
    termination_date: (formData.get('termination_date') as string) || null,
    has_special_contract: formData.get('has_special_contract') === 'true',
    is_active: formData.get('is_active') === 'true',
    address: {
      street: toUpper(formData.get('address_street')) || '',
      city: toUpper(formData.get('address_city')) || '',
      region: toUpper(formData.get('address_region')) || '',
      comuna: toUpper(formData.get('address_comuna')) || '',
    },
    // Emergency Contact
    emergency_contact_name: toUpper(formData.get('emergency_contact_name')) || null,
    emergency_contact_relationship: toUpper(formData.get('emergency_contact_relationship')) || null,
    emergency_contact_phone: toUpper(formData.get('emergency_contact_phone')) || null,
    // Clothing Sizes
    clothing_tshirt_size: toUpper(formData.get('clothing_tshirt_size')) || null,
    clothing_polar_size: toUpper(formData.get('clothing_polar_size')) || null,
    clothing_pants_size_letter: toUpper(formData.get('clothing_pants_size_letter')) || null,
    clothing_pants_size_number: toUpper(formData.get('clothing_pants_size_number')) || null,
    clothing_shoe_size: toUpper(formData.get('clothing_shoe_size')) || null,
    clothing_parka_size: toUpper(formData.get('clothing_parka_size')) || null,
    clothing_overall_size: toUpper(formData.get('clothing_overall_size')) || null,
    custom_clothing_sizes: (() => {
      const custom: Record<string, string> = {};
      for (const [key, val] of formData.entries()) {
        if (key.startsWith('clothing_custom_') && typeof val === 'string' && val.trim()) {
          custom[key] = val.trim().toUpperCase();
        }
      }
      return custom;
    })(),

    // Social Security (AFP & Health)
    afp: toUpper(formData.get('afp')) || null,
    health_system: toUpper(formData.get('health_system')) || null,
    isapre: (formData.get('health_system') as string)?.toUpperCase() === 'ISAPRE' ? toUpper(formData.get('isapre')) : null,

    // Gender & Bank Details
    gender: toUpper(formData.get('gender')) || null,
    bank_account_type: toUpper(formData.get('bank_account_type')) || null,
    bank_name: toUpper(formData.get('bank_name')) || null,
    bank_account_number: toUpper(formData.get('bank_account_number')) || null,

    // Contract fields
    nationality: toUpper(formData.get('nationality')) || 'CHILENA',
    marital_status: toUpper(formData.get('marital_status')) || null,
    contract_type: ((formData.get('contract_type') as 'PLAZO_FIJO' | 'INDEFINIDO') || 'PLAZO_FIJO'),
    contract_start_date: (formData.get('contract_start_date') as string) || (formData.get('hire_date') as string) || null,
    contract_duration_days: formData.get('contract_duration_days') ? parseInt(formData.get('contract_duration_days') as string, 10) : null,
    contract_end_date: (formData.get('contract_end_date') as string) || null,
    indefinite_contract_date: (formData.get('indefinite_contract_date') as string) || null,
  };

  // Calculate contract_end_date if prazo fijo and start date + duration provided
  if (personnelData.contract_type === 'PLAZO_FIJO' && personnelData.contract_start_date && personnelData.contract_duration_days) {
    try {
      personnelData.contract_end_date = format(addDays(parseISO(personnelData.contract_start_date), personnelData.contract_duration_days), 'yyyy-MM-dd');
    } catch {
      // Keep existing contract_end_date if calculation fails
    }
  } else if (personnelData.contract_type === 'INDEFINIDO') {
    personnelData.contract_duration_days = null;
    personnelData.contract_end_date = null;
  }

  const todayStr = new Date().toLocaleDateString('sv');
  if (personnelData.termination_date && personnelData.termination_date <= todayStr) {
    personnelData.is_active = false;
  }

  // rls-migrated
  let { data: person, error: insertError } = await supabase.from('personnel').insert(personnelData).select('id').single();
  if (insertError && (insertError.message?.includes('requires_shifts') || insertError.code === '42703')) {
    delete (personnelData as any).requires_shifts;
    // rls-migrated
    const retry = await supabase.from('personnel').insert(personnelData).select('id').single();
    person = retry.data;
    insertError = retry.error;
  }
  if (insertError) return { success: false, error: insertError.message };

  // Create initial contract history record
  if (person?.id && personnelData.contract_start_date) {
    const { data: { user } } = await supabase.auth.getUser();
    // rls-migrated
    await supabase.from('personnel_contract_history').insert({
      personnel_id: person.id,
      contract_type: personnelData.contract_type || 'PLAZO_FIJO',
      start_date: personnelData.contract_start_date,
      duration_days: personnelData.contract_type === 'PLAZO_FIJO' ? personnelData.contract_duration_days : null,
      end_date: personnelData.contract_type === 'PLAZO_FIJO' ? personnelData.contract_end_date : null,
      notes: 'Contrato inicial',
      created_by: user?.id || null,
    });
  }

  // Handle system access if requested
  if (formData.get('enable_access') === 'true' && personnelData.email) {
    // Determine role based on position
    let role: 'SUPERVISOR' | 'USER' = 'USER';
    if (personnelData.main_position) {
      // rls-migrated
      const { data: pos } = await supabase.from('positions').select('name').eq('id', personnelData.main_position).single();
      if (pos?.name.toUpperCase().includes('SUPERVISOR')) {
        role = 'SUPERVISOR';
      }
    }
    if (person?.id) {
      await enablePersonnelAccess(person.id, personnelData.email, role);
    }
  }

  safeRevalidatePath('/personnel');
  safeRevalidatePath('/shifts/daily');
  triggerWommSync();
  return { success: true, error: null };
}

export async function updatePersonnel(
  id: string,
  formData: FormData
): Promise<{ success: boolean; error: string | null }> {
  const auth = await requireActionAuth({ permission: 'managePersonnel' });
  if (!auth.ok) {
    return { success: false, error: auth.error };
  }

  const supabase = await createClient();

  const secondaryPositions = formData.get('secondary_positions') as string;
  const driverLicenses = formData.get('driver_licenses') as string;

  const updateData: Partial<Personnel> & Record<string, any> = {
    company_id: formData.get('company_id') as string,
    first_name: toUpper(formData.get('first_name')),
    last_name_father: toUpper(formData.get('last_name_father')),
    last_name_mother: toUpper(formData.get('last_name_mother')) || '',
    rut: toUpper(formData.get('rut')),
    email: (formData.get('email') as string)?.trim().toLowerCase() || null,
    birth_date: formData.get('birth_date') as string,
    phone: toUpper(formData.get('phone')) || '',
    corporate_phone: toUpper(formData.get('corporate_phone')) || null,
    main_position: formData.get('main_position') as string,
    secondary_positions: secondaryPositions ? secondaryPositions.split(',').map(s => s.trim()).filter(Boolean) : [],
    driver_licenses: driverLicenses ? driverLicenses.split(',').map(s => s.trim()).filter(Boolean) : [],
    prefers_night: formData.get('prefers_night') === 'true',
    avoids_night: formData.get('avoids_night') === 'true',
    requires_shifts: formData.get('requires_shifts') !== null ? (formData.get('requires_shifts') === 'true' || formData.get('requires_shifts') === 'on') : true,
    fixed_shift_id: (formData.get('fixed_shift_id') as string) || null,
    rotation_pattern: (formData.get('rotation_pattern') as string) || '5x2',
    parent_personnel_id: formData.get('parent_personnel_id') || undefined,
    hire_date: (formData.get('hire_date') as string) || null,
    termination_date: (formData.get('termination_date') as string) || null,
    has_special_contract: formData.get('has_special_contract') === 'true',
    is_active: formData.get('is_active') === 'true',
    address: {
      street: toUpper(formData.get('address_street')) || '',
      city: toUpper(formData.get('address_city')) || '',
      region: toUpper(formData.get('address_region')) || '',
      comuna: toUpper(formData.get('address_comuna')) || '',
    },
    // Emergency Contact
    emergency_contact_name: toUpper(formData.get('emergency_contact_name')) || null,
    emergency_contact_relationship: toUpper(formData.get('emergency_contact_relationship')) || null,
    emergency_contact_phone: toUpper(formData.get('emergency_contact_phone')) || null,
    // Clothing Sizes
    clothing_tshirt_size: toUpper(formData.get('clothing_tshirt_size')) || null,
    clothing_polar_size: toUpper(formData.get('clothing_polar_size')) || null,
    clothing_pants_size_letter: toUpper(formData.get('clothing_pants_size_letter')) || null,
    clothing_pants_size_number: toUpper(formData.get('clothing_pants_size_number')) || null,
    clothing_shoe_size: toUpper(formData.get('clothing_shoe_size')) || null,
    clothing_parka_size: toUpper(formData.get('clothing_parka_size')) || null,
    clothing_overall_size: toUpper(formData.get('clothing_overall_size')) || null,
    custom_clothing_sizes: (() => {
      const custom: Record<string, string> = {};
      for (const [key, val] of formData.entries()) {
        if (key.startsWith('clothing_custom_') && typeof val === 'string' && val.trim()) {
          custom[key] = val.trim().toUpperCase();
        }
      }
      return custom;
    })(),

    // Social Security (AFP & Health)
    afp: toUpper(formData.get('afp')) || null,
    health_system: toUpper(formData.get('health_system')) || null,
    isapre: (formData.get('health_system') as string)?.toUpperCase() === 'ISAPRE' ? toUpper(formData.get('isapre')) : null,

    // Gender & Bank Details
    gender: toUpper(formData.get('gender')) || null,
    bank_account_type: toUpper(formData.get('bank_account_type')) || null,
    bank_name: toUpper(formData.get('bank_name')) || null,
    bank_account_number: toUpper(formData.get('bank_account_number')) || null,

    // Contract fields
    nationality: toUpper(formData.get('nationality')) || 'CHILENA',
    marital_status: toUpper(formData.get('marital_status')) || null,
    contract_type: ((formData.get('contract_type') as 'PLAZO_FIJO' | 'INDEFINIDO') || 'PLAZO_FIJO'),
    contract_start_date: (formData.get('contract_start_date') as string) || (formData.get('hire_date') as string) || null,
    contract_duration_days: formData.get('contract_duration_days') ? parseInt(formData.get('contract_duration_days') as string, 10) : null,
    contract_end_date: (formData.get('contract_end_date') as string) || null,
    indefinite_contract_date: (formData.get('indefinite_contract_date') as string) || null,
  };

  // Calculate contract_end_date if prazo fijo and start date + duration provided
  if (updateData.contract_type === 'PLAZO_FIJO' && updateData.contract_start_date && updateData.contract_duration_days) {
    try {
      updateData.contract_end_date = format(addDays(parseISO(updateData.contract_start_date), updateData.contract_duration_days), 'yyyy-MM-dd');
    } catch {
      // Keep existing contract_end_date if calculation fails
    }
  } else if (updateData.contract_type === 'INDEFINIDO') {
    updateData.contract_duration_days = null;
    updateData.contract_end_date = null;
  }

  const todayStr = new Date().toLocaleDateString('sv');
  if (updateData.termination_date && updateData.termination_date <= todayStr) {
    updateData.is_active = false;
  }


  // Check previous state for user revocation logic
  // rls-migrated
  const { data: previousPerson } = await supabase.from('personnel').select('user_id, is_active').eq('id', id).single();

  const wasActive = previousPerson?.is_active ?? true;
  const isNowActive = updateData.is_active;

  if (wasActive && !isNowActive) {
    // Transitioning from active to inactive (dar de baja)
    updateData.inactive_reason = (formData.get('inactive_reason') as string) || null;
  } else if (!wasActive && isNowActive) {
    // Transitioning from inactive to active: clear reasons
    updateData.inactive_reason = null;
    updateData.rejection_reason = null;
  }

  const shouldRevoke = previousPerson?.user_id && previousPerson.is_active !== updateData.is_active && !updateData.is_active;
  const updatePayload = shouldRevoke ? { ...updateData, user_id: null } : updateData;

  // Use adminClient for the update to bypass RLS on is_active column
  let updateError: any = null;
  try {
    const adminForUpdate = createAdminClient();
    const { error } = await adminForUpdate
      // rls-migrated
      .from('personnel')
      .update(updatePayload)
      .eq('id', id);
    updateError = error;
  } catch (adminErr) {
    // Fallback to regular client if admin client unavailable
    console.warn('[updatePersonnel] Admin client unavailable, falling back to regular client:', adminErr);
    const { error } = await supabase
      // rls-migrated
      .from('personnel')
      .update(updatePayload)
      .eq('id', id);
    updateError = error;
  }

  if (updateError && (updateError.message?.includes('requires_shifts') || updateError.code === '42703')) {
    delete (updatePayload as any).requires_shifts;
    const adminForUpdate = createAdminClient();
    // rls-migrated
    const { error } = await adminForUpdate.from('personnel').update(updatePayload).eq('id', id);
    updateError = error;
  }

  if (updateError) return { success: false, error: updateError.message };

  // If transitioning to inactive, delete documents to free up space
  if (wasActive && !isNowActive) {
    try {
      const adminClient = createAdminClient();
      await deletePersonnelDocumentsAndLetters(id, adminClient);
    } catch (cleanErr) {
      console.error('Error during automatic document deletion for inactive personnel:', cleanErr);
    }
  }

  // Handle deleting/revoking user account if deactivated
  if (shouldRevoke && previousPerson?.user_id) {
    try {
      const userId = previousPerson.user_id;
      // Delete from custom 'users' table
      // rls-migrated
      await supabase.from('users').delete().eq('id', userId);

      // Delete from Supabase Auth
      const adminClient = createAdminClient();
      await adminClient.auth.admin.deleteUser(userId);
    } catch (revokeError) {
      console.error('Error revoking user auth on deactivation:', revokeError);
    }
  }

  // Handle system access
  const enableRequested = formData.get('enable_access') === 'true';
  // rls-migrated
  const { data: existing } = await supabase.from('personnel').select('user_id').eq('id', id).single();
  
  if (enableRequested && updateData.email) {
    if (!existing?.user_id) {
      let role: 'SUPERVISOR' | 'USER' = 'USER';
      if (updateData.main_position) {
        // rls-migrated
        const { data: pos } = await supabase.from('positions').select('name').eq('id', updateData.main_position).single();
        if (pos?.name.toUpperCase().includes('SUPERVISOR')) {
          role = 'SUPERVISOR';
        }
      }
      await enablePersonnelAccess(id, updateData.email, role);
    }
  } else if (!enableRequested && existing?.user_id) {
    // If access was previously enabled but now requested to be disabled, revoke access!
    await disablePersonnelAccess(id);
  }

  // Clean up shift assignments and transport requests if deactivated or terminated
  if (!updateData.is_active || updateData.termination_date) {
    try {
      const adminClient = createAdminClient();
      // rls-migrated
      let shiftQuery = adminClient.from('shift_assignments').update({ status: 'cancelled' }).eq('personnel_id', id);
      // rls-migrated
      let transportQuery = adminClient.from('transport_requests').delete().eq('personnel_id', id);

      if (updateData.termination_date) {
        // Terminated: cancel starting strictly after termination date
        shiftQuery = shiftQuery.gt('date', updateData.termination_date);
        transportQuery = transportQuery.gt('date', updateData.termination_date);
      } else if (!updateData.is_active) {
        // Deactivated: cancel starting from today (local time YYYY-MM-DD)
        const todayStr = new Date().toLocaleDateString('sv');
        shiftQuery = shiftQuery.gte('date', todayStr);
        transportQuery = transportQuery.gte('date', todayStr);
      }

      await Promise.all([shiftQuery, transportQuery]);
    } catch (cleanError) {
      console.error('[PERSONNEL-UPDATE] Error cleaning up assignments/transport:', cleanError);
    }
  }

  safeRevalidatePath('/personnel');
  safeRevalidatePath(`/personnel/${id}`);
  safeRevalidatePath('/shifts/assignments');
  safeRevalidatePath('/shifts/roster');
  safeRevalidatePath('/shifts/daily');
  safeRevalidatePath('/dashboard');
  triggerWommSync();
  return { success: true, error: null };
}

export async function updatePersonnelRequiresTransport(
  id: string,
  requiresTransport: boolean
): Promise<{ success: boolean; error: string | null }> {
  const auth = await requireActionAuth({ permission: 'managePersonnel' });
  if (!auth.ok) {
    return { success: false, error: auth.error };
  }

  const supabase = await createClient();
  const { error } = await supabase
    // rls-migrated
    .from('personnel')
    .update({ requires_transport: requiresTransport })
    .eq('id', id);

  if (error) {
    return { success: false, error: error.message };
  }

  safeRevalidatePath('/personnel');
  safeRevalidatePath(`/personnel/${id}`);
  safeRevalidatePath('/transport');
  return { success: true, error: null };
}

export async function deletePersonnel(
  id: string,
  reason?: string,
  refusedTica: boolean = false,
  refusedPcp: boolean = false,
  terminationDate?: string
): Promise<{ success: boolean; error: string | null }> {
  const auth = await requireActionAuth({ permission: 'managePersonnel' });
  if (!auth.ok) {
    return { success: false, error: auth.error };
  }

  const supabase = await createClient();
  const adminClient = createAdminClient();

  // Check if they have TICA or PCP documents
  const { data: docs } = await adminClient
    // rls-migrated
    .from('documents')
    .select('*, definition:document_definitions(name)')
    .eq('personnel_id', id);

  const ticaDoc = docs?.find((d: any) =>
    (d.definition?.name || d.type || '').toLowerCase().includes('tica')
  );
  const pcpDoc = docs?.find((d: any) =>
    (d.definition?.name || d.type || '').toLowerCase().includes('pcp')
  );

  const hasTica = !!ticaDoc;
  const hasPcp = !!pcpDoc;

  let dismissalStatus: 'pending' | 'completed' = 'completed';
  const recordsToCreate = [];

  if (hasTica) {
    dismissalStatus = 'pending';
    recordsToCreate.push({
      personnel_id: id,
      credential_type: 'TICA',
      refused_to_return: refusedTica,
      credential_image_url: ticaDoc.file_url || null,
      status: 'pending'
    });
  }

  if (hasPcp) {
    dismissalStatus = 'pending';
    recordsToCreate.push({
      personnel_id: id,
      credential_type: 'PCP',
      refused_to_return: refusedPcp,
      credential_image_url: pcpDoc.file_url || null,
      status: 'pending'
    });
  }

  if (recordsToCreate.length > 0) {
    const { error: recError } = await adminClient
      // rls-migrated
      .from('dismissal_records')
      .insert(recordsToCreate);
    if (recError) {
      console.error('[PERSONNEL-DELETE] Error creating dismissal records:', recError);
      return { success: false, error: recError.message };
    }
  }

  // Soft delete — mark as inactive & set dismissal_status & termination_date
  const { error } = await adminClient
    // rls-migrated
    .from('personnel')
    .update({ 
      is_active: false,
      inactive_reason: reason || null,
      dismissal_status: dismissalStatus,
      termination_date: terminationDate || new Date().toISOString().split('T')[0]
    })
    .eq('id', id);

  if (error) return { success: false, error: error.message };

  // Clean up future shift assignments and transport requests starting from today
  try {
    const todayStr = new Date().toLocaleDateString('sv');
    await Promise.all([
      // rls-migrated
      adminClient.from('shift_assignments').update({ status: 'cancelled' }).eq('personnel_id', id).gte('date', todayStr),
      // rls-migrated
      adminClient.from('transport_requests').delete().eq('personnel_id', id).gte('date', todayStr)
    ]);
  } catch (cleanError) {
    console.error('[PERSONNEL-DELETE] Error cleaning up assignments/transport:', cleanError);
  }

  // 1. Get user_id if exists
  // rls-migrated
  const { data: person } = await supabase.from('personnel').select('user_id').eq('id', id).single();
  
  if (person?.user_id) {
    try {
      await adminClient.auth.admin.updateUserById(person.user_id, { ban_duration: '87600h' });
    } catch (err) {
      console.error('Error banning user during deletion:', err);
    }
  }

  if (dismissalStatus === 'completed') {
    // Clean up uploaded documents and warning letters to free up space (only if no formal process is needed)
    await deletePersonnelDocumentsAndLetters(id, adminClient);
  }

  safeRevalidatePath('/personnel');
  safeRevalidatePath('/shifts/assignments');
  safeRevalidatePath('/shifts/roster');
  safeRevalidatePath('/shifts/daily');
  safeRevalidatePath('/dashboard');
  triggerWommSync();
  return { success: true, error: null };
}

export async function bulkImportPersonnel(
  rawData: any[]
): Promise<{ imported: number; error: string | null }> {
  const auth = await requireActionAuth({ permission: 'managePersonnel' });
  if (!auth.ok) {
    return { imported: 0, error: auth.error };
  }

  const supabase = await createClient();

  // 1. Fetch lookup maps
  const [{ data: companies }, { data: positions }] = await Promise.all([
    // rls-migrated
    supabase.from('companies').select('id, name'),
    // rls-migrated
    supabase.from('positions').select('id, name'),
  ]);

  const companyMap = Object.fromEntries(companies?.map(c => [c.name.toLowerCase().trim(), c.id]) || []);
  const positionMap = Object.fromEntries(positions?.map(p => [p.name.toLowerCase().trim(), p.id]) || []);

  // 2. Map and Validate
  const personnelToInsert = rawData.map((row, index) => {
    const compName = (row.empresa || '').toLowerCase().trim();
    const posName = (row.cargo_principal || '').toLowerCase().trim();
    
    const companyId = companyMap[compName];
    const positionId = posName ? positionMap[posName] : null;

    if (!companyId) throw new Error(`Fila ${index + 2}: Empresa '${row.empresa}' no encontrada. Crea la empresa primero.`);
    if (posName && !positionId) throw new Error(`Fila ${index + 2}: Cargo '${row.cargo_principal}' no encontrado. Crea el cargo primero.`);

    return {
      company_id: companyId,
      first_name: row.nombre,
      last_name_father: row.apellido_paterno,
      last_name_mother: row.apellido_materno || '',
      rut: row.rut,
      email: row.email || null,
      birth_date: row.fecha_nacimiento, // Espera YYYY-MM-DD
      phone: row.telefono || '',
      main_position: positionId,
      is_active: true
    };
  });

  // 3. Upsert (Insert or Update on Conflict RUT)
  const { error } = await supabase
    // rls-migrated
    .from('personnel')
    .upsert(personnelToInsert, { onConflict: 'rut' });

  if (error) return { imported: 0, error: error.message };

  safeRevalidatePath('/personnel');
  return { imported: personnelToInsert.length, error: null };
}

export async function updateDocumentStatus(
  documentId: string,
  status: 'APPROVED' | 'REJECTED' | 'PENDING',
  rejectionReason?: string
): Promise<{ success: boolean; error: string | null }> {
  const auth = await requireActionAuth({ permission: 'manageDocuments' });
  if (!auth.ok) {
    return { success: false, error: auth.error };
  }

  const supabase = await createClient();

  const { error } = await supabase
    // rls-migrated
    .from('documents')
    .update({ 
      status, 
      rejection_reason: rejectionReason || null,
      reviewed_at: new Date().toISOString()
    })
    .eq('id', documentId);

  if (error) return { success: false, error: error.message };

  safeRevalidatePath('/personnel');

  if (status === 'REJECTED') {
    try {
      // 1. Fetch document info
      const { data: docData, error: docFetchError } = await supabase
        // rls-migrated
        .from('documents')
        .select('type, definition_id, personnel_id')
        .eq('id', documentId)
        .single();

      if (!docFetchError && docData) {
        // 2. Fetch definition name if available
        let docName = docData.type || 'Documento';
        if (docData.definition_id) {
          const { data: defData } = await supabase
            // rls-migrated
            .from('document_definitions')
            .select('name')
            .eq('id', docData.definition_id)
            .single();
          if (defData?.name) {
            docName = defData.name;
          }
        }

        // 3. Fetch personnel info (with emergency contact to make sure we load what's needed, but phone is the goal)
        const { data: workerData } = await supabase
          // rls-migrated
          .from('personnel')
          .select('first_name, phone')
          .eq('id', docData.personnel_id)
          .single();

        if (workerData && workerData.phone) {
          const cleanPhone = workerData.phone.replace(/\D/g, '');
          if (cleanPhone.length >= 8) {
            let formattedPhone = cleanPhone;
            if (formattedPhone.length === 8) formattedPhone = '569' + formattedPhone;
            if (formattedPhone.length === 9 && !formattedPhone.startsWith('56')) formattedPhone = '56' + formattedPhone;
            
            if (!formattedPhone.includes('@')) {
              formattedPhone = `${formattedPhone}@c.us`;
            }

            const platformUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://hrm-roster-manager.vercel.app';
            
            const message = `Hola *${workerData.first_name || 'Trabajador'}* ⚠️\n\n` +
              `Te informamos que tu documento *${docName}* ha sido rechazado.\n\n` +
              `*Motivo del rechazo:*\n${rejectionReason || 'No especificado'}\n\n` +
              `Por favor, ingresa a la plataforma para volver a subir el documento corregido:\n` +
              `🔗 ${platformUrl}/worker/documents\n\n` +
              `¡Muchas gracias!`;

            const whatsAppResult = await sendWhatsAppMessage(formattedPhone, message);
            if (!whatsAppResult.success) {
              console.error('Error sending WhatsApp rejection message:', whatsAppResult.error);
            }
          }
        }
      }
    } catch (whatsAppErr) {
      console.error('WhatsApp notification error on document rejection:', whatsAppErr);
    }
  }

  return { success: true, error: null };
}

export async function enablePersonnelAccess(
  personnelId: string,
  email: string,
  role: 'SUPERVISOR' | 'USER'
): Promise<{ success: boolean; error: string | null }> {
  const auth = await requireActionAuth({ permission: 'managePersonnel' });
  if (!auth.ok) {
    return { success: false, error: auth.error };
  }

  // El tipo TypeScript no protege en tiempo de ejecución: el rol viene del cliente, solo se permiten estos dos
  if (role !== 'SUPERVISOR' && role !== 'USER') {
    return { success: false, error: 'Rol no permitido para habilitar acceso de trabajador.' };
  }

  const supabase = await createClient();
  const adminClient = createAdminClient();

  try {
    // 1. Get personnel info for the password (RUT)
    const { data: person, error: fetchError } = await supabase
      // rls-migrated
      .from('personnel')
      .select('rut, first_name, last_name_father')
      .eq('id', personnelId)
      .single();

    if (fetchError || !person) throw new Error('No se encontró la ficha del trabajador');

    const cleanRut = person.rut.replace(/[.-]/g, '').toUpperCase();
    const fullName = `${person.first_name} ${person.last_name_father}`;

    // 2. Create user in Supabase Auth
    const { data: authUser, error: authError } = await adminClient.auth.admin.createUser({
      email,
      password: cleanRut,
      email_confirm: true,
      user_metadata: { 
        full_name: fullName,
        role: role
      }
    });

    if (authError) throw new Error(`Error Auth: ${authError.message}`);
    if (!authUser.user) throw new Error('No se pudo crear el usuario en Auth');

    const userId = authUser.user.id;

    // 3. Link to Personnel record
    const { error: linkError } = await supabase
      // rls-migrated
      .from('personnel')
      .update({ user_id: userId, email })
      .eq('id', personnelId);

    if (linkError) throw new Error(`Error vinculación: ${linkError.message}`);

    // La contraseña inicial (RUT) es TEMPORAL: cambio obligatorio al primer acceso (máx. 24 h)
    const tempMark = await markTemporaryPassword({ userId, issuedBy: auth.userId, issuedByRole: auth.role });
    if (!tempMark.ok) throw new Error('No se pudo registrar la contraseña como temporal');

    // 4. Perfil en 'users' con service_role: el trigger de Fase 1A.1 solo admite ADMIN o service_role para crear/modificar roles
    //    (handle_new_user ya pudo crear la fila con rol USER; se hace upsert del rol autorizado)
    const { error: profileError } = await adminClient
      // rls-migrated
      .from('users')
      .upsert({
        id: userId,
        email,
        full_name: fullName,
        role: role,
        created_at: new Date().toISOString()
      }, { onConflict: 'id' });

    if (profileError) {
      console.warn('Warning: Profile record not created, but Auth user exists:', profileError.message);
    }

    safeRevalidatePath('/personnel');
    safeRevalidatePath(`/personnel/${personnelId}`);
    return { success: true, error: null };
  } catch (error: any) {
    console.error('Error enabling access:', error);
    return { success: false, error: error.message };
  }
}

export async function disablePersonnelAccess(
  personnelId: string
): Promise<{ success: boolean; error: string | null }> {
  const auth = await requireActionAuth({ permission: 'managePersonnel' });
  if (!auth.ok) {
    return { success: false, error: auth.error };
  }

  const supabase = await createClient();
  const adminClient = createAdminClient();

  try {
    // 1. Get personnel record to find the user_id
    const { data: person, error: fetchError } = await supabase
      // rls-migrated
      .from('personnel')
      .select('user_id')
      .eq('id', personnelId)
      .single();

    if (fetchError || !person) throw new Error('No se encontró la ficha del trabajador');
    if (!person.user_id) return { success: true, error: null }; // Already no access

    const userId = person.user_id;

    // 2. Unlink from Personnel record (set user_id to null)
    const { error: unlinkError } = await supabase
      // rls-migrated
      .from('personnel')
      .update({ user_id: null })
      .eq('id', personnelId);

    if (unlinkError) throw new Error(`Error desvinculación: ${unlinkError.message}`);

    // 3. Delete from custom 'users' table
    // rls-migrated
    await supabase.from('users').delete().eq('id', userId);

    // 4. Delete from Supabase Auth
    const { error: authDeleteError } = await adminClient.auth.admin.deleteUser(userId);
    if (authDeleteError) {
      console.warn('Warning: Auth user not deleted, but unlinked in database:', authDeleteError.message);
    }

    safeRevalidatePath('/personnel');
    safeRevalidatePath(`/personnel/${personnelId}`);
    return { success: true, error: null };
  } catch (error: any) {
    console.error('Error disabling access:', error);
    return { success: false, error: error.message };
  }
}


export async function resetPasswordToRut(
  personnelId: string
): Promise<{ success: boolean; error: string | null }> {
  const auth = await requireActionAuth({ permission: 'managePersonnel' });
  if (!auth.ok) {
    return { success: false, error: auth.error };
  }

  const supabase = await createClient();
  const adminClient = createAdminClient();

  try {
    const { data: person, error: fetchError } = await supabase
      // rls-migrated
      .from('personnel')
      .select('rut, email, user_id')
      .eq('id', personnelId)
      .single();

    if (fetchError || !person) throw new Error('No se encontró la ficha del trabajador');
    if (!person.user_id) throw new Error('El trabajador no tiene acceso al sistema activado');

    const cleanRut = person.rut.replace(/[.-]/g, '').toUpperCase();

    const { error: authError } = await adminClient.auth.admin.updateUserById(
      person.user_id,
      { password: cleanRut }
    );

    if (authError) throw new Error(`Error Auth: ${authError.message}`);

    // La contraseña restablecida (RUT) es TEMPORAL: cambio obligatorio al próximo acceso (máx. 24 h)
    const tempMark = await markTemporaryPassword({ userId: person.user_id, issuedBy: auth.userId, issuedByRole: auth.role });
    if (!tempMark.ok) throw new Error('La contraseña se restableció, pero no se pudo registrar como temporal');

    return { success: true, error: null };
  } catch (error: any) {
    console.error('Error resetting password:', error);
    return { success: false, error: error.message };
  }
}

export async function deleteDocumentAction(
  id: string
): Promise<{ success: boolean; error: string | null }> {
  const auth = await requireActionAuth({ permission: 'manageDocuments' });
  if (!auth.ok) {
    return { success: false, error: auth.error };
  }

  const adminClient = createSupabaseAdminClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  );

  // Fetch record first to get file URL and personnel_id for revalidation
  const { data: doc } = await adminClient
    // rls-migrated
    .from('documents')
    .select('id, file_url, personnel_id')
    .eq('id', id)
    .single();

  // Remove storage file
  if (doc?.file_url) {
    const marker = '/documents/';
    const idx = doc.file_url.lastIndexOf(marker);
    if (idx !== -1) {
      const storagePath = doc.file_url.substring(idx + marker.length);
      await adminClient.storage.from('documents').remove([storagePath]);
    }
  }

  // rls-migrated
  const { error } = await adminClient.from('documents').delete().eq('id', id);
  if (error) return { success: false, error: error.message };

  if (doc?.personnel_id) {
    await syncDependentDocumentsExpiration(doc.personnel_id, adminClient);
    safeRevalidatePath(`/personnel/${doc.personnel_id}`);
  }
  safeRevalidatePath('/documents');
  return { success: true, error: null };
}

// Generar token de invitación
export async function createOnboardingToken(
  companyId: string
): Promise<{ success: boolean; token: string | null; error: string | null }> {
  try {
    const auth = await requireActionAuth({ roles: ['ADMIN', 'HR'] });
    if (!auth.ok) {
      return { success: false, token: null, error: auth.error };
    }

    const supabase = await createClient();
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 7); // Expiración en 7 días

    const { data, error } = await supabase
      // rls-migrated
      .from('onboarding_tokens')
      .insert({
        company_id: companyId,
        expires_at: expiresAt.toISOString(),
        created_by: auth.userId
      })
      .select('token')
      .single();

    if (error) throw error;
    return { success: true, token: data.token, error: null };
  } catch (error: any) {
    console.error('Error creating onboarding token:', error);
    return { success: false, token: null, error: error.message };
  }
}

// Listar postulaciones pendientes
export async function listPendingOnboarding(
  companyId?: string
): Promise<{ data: Personnel[]; error: string | null }> {
  try {
    const auth = await requireActionAuth({ roles: ['ADMIN', 'HR'] });
    if (!auth.ok) {
      return { data: [], error: auth.error };
    }

    const supabase = await createClient();
    let query = supabase
      // rls-migrated
      .from('personnel')
      .select('*')
      .eq('onboarding_status', 'pending');

    if (companyId) {
      query = query.eq('company_id', companyId);
    }

    const { data, error } = await query;
    if (error) throw error;

    return { data: data || [], error: null };
  } catch (error: any) {
    console.error('Error listing pending onboarding:', error);
    return { data: [], error: error.message };
  }
}

// Aprobar postulación asignando cargo y rotación
export async function approveOnboarding(
  personnelId: string,
  mainPositionId: string,
  rotationPattern: string,
  fixedShiftId?: string | null,
  enableAccess?: boolean,
  contractType: 'PLAZO_FIJO' | 'INDEFINIDO' = 'PLAZO_FIJO',
  contractDurationDays?: number | null,
  contractStartDate?: string | null
): Promise<{ success: boolean; error: string | null }> {
  try {
    const auth = await requireActionAuth({ roles: ['ADMIN', 'HR'] });
    if (!auth.ok) {
      return { success: false, error: auth.error };
    }

    const supabase = await createClient();
    const admin = createAdminClient();

    // 1. Fetch postulation details
    const { data: personnel, error: fetchErr } = await supabase
      // rls-migrated
      .from('personnel')
      .select('*')
      .eq('id', personnelId)
      .single();

    if (fetchErr || !personnel) throw new Error('No se encontró la ficha de postulación');

    const startDate = contractStartDate || new Date().toISOString().split('T')[0];
    let endDate: string | null = null;
    let duration: number | null = null;

    if (contractType === 'PLAZO_FIJO') {
      duration = contractDurationDays || 90; // Default to 90 days if not provided
      try {
        endDate = format(addDays(parseISO(startDate), duration), 'yyyy-MM-dd');
      } catch {
        // ignore
      }
    }

    // 2. Update status and configure roster & contract fields
    const { error: updateErr } = await admin
      // rls-migrated
      .from('personnel')
      .update({
        onboarding_status: 'approved',
        is_active: true,
        main_position: mainPositionId,
        rotation_pattern: rotationPattern,
        fixed_shift_id: fixedShiftId || null,
        hire_date: startDate,
        contract_type: contractType,
        contract_start_date: startDate,
        contract_duration_days: duration,
        contract_end_date: endDate,
        indefinite_contract_date: contractType === 'INDEFINIDO' ? startDate : null,
        rejection_reason: null,
        inactive_reason: null
      })
      .eq('id', personnelId);

    if (updateErr) throw updateErr;

    // Insert first contract history record
    // rls-migrated
    await admin.from('personnel_contract_history').insert({
      personnel_id: personnelId,
      contract_type: contractType,
      start_date: startDate,
      duration_days: duration,
      end_date: endDate,
      notes: 'Contrato inicial al aprobar postulación',
      created_by: auth.userId,
    });

    // 3. Create system access if email is present and requested
    if (enableAccess && personnel.email) {
      let role: 'SUPERVISOR' | 'USER' = 'USER';
      const { data: pos } = await supabase
        // rls-migrated
        .from('positions')
        .select('name')
        .eq('id', mainPositionId)
        .single();
      
      if (pos?.name.toUpperCase().includes('SUPERVISOR')) {
        role = 'SUPERVISOR';
      }
      
      await enablePersonnelAccess(personnelId, personnel.email, role);
    }

    safeRevalidatePath('/personnel');
    safeRevalidatePath('/dashboard');
    return { success: true, error: null };
  } catch (error: any) {
    console.error('Error approving onboarding:', error);
    return { success: false, error: error.message };
  }
}

// Rechazar postulación
export async function rejectOnboarding(
  personnelId: string,
  reason: string
): Promise<{ success: boolean; error: string | null }> {
  try {
    const auth = await requireActionAuth({ roles: ['ADMIN', 'HR'] });
    if (!auth.ok) {
      return { success: false, error: auth.error };
    }

    const admin = createAdminClient();
    const { error } = await admin
      // rls-migrated
      .from('personnel')
      .update({
        onboarding_status: 'rejected',
        is_active: false,
        rejection_reason: reason
      })
      .eq('id', personnelId);

    if (error) throw error;

    // Clean up uploaded documents to free up space
    await deletePersonnelDocumentsAndLetters(personnelId, admin);

    safeRevalidatePath('/personnel');
    return { success: true, error: null };
  } catch (error: any) {
    console.error('Error rejecting onboarding:', error);
    return { success: false, error: error.message };
  }
}

// ── Contract Management Actions ───────────────────────────────────────────────

export async function changeToIndefiniteContract(
  personnelId: string,
  changeDate: string,
  notes?: string
): Promise<{ success: boolean; error: string | null }> {
  try {
    const auth = await requireActionAuth({ permission: 'managePersonnel' });
    if (!auth.ok) {
      return { success: false, error: auth.error };
    }

    const supabase = await createClient();
    const admin = createAdminClient();

    // 1. Close current fixed-term contract history if open
    const { data: latestHistory } = await supabase
      // rls-migrated
      .from('personnel_contract_history')
      .select('id')
      .eq('personnel_id', personnelId)
      .is('end_date', null)
      .order('start_date', { ascending: false })
      .limit(1);

    if (latestHistory && latestHistory.length > 0) {
      await admin
        // rls-migrated
        .from('personnel_contract_history')
        .update({ end_date: changeDate })
        .eq('id', latestHistory[0].id);
    }

    // 2. Update personnel record
    const { error: updateErr } = await admin
      // rls-migrated
      .from('personnel')
      .update({
        contract_type: 'INDEFINIDO',
        indefinite_contract_date: changeDate,
        contract_start_date: changeDate,
        contract_duration_days: null,
        contract_end_date: null,
      })
      .eq('id', personnelId);

    if (updateErr) throw updateErr;

    // 3. Insert new indefinite contract history entry
    const { data: { user } } = await supabase.auth.getUser();
    // rls-migrated
    await admin.from('personnel_contract_history').insert({
      personnel_id: personnelId,
      contract_type: 'INDEFINIDO',
      start_date: changeDate,
      duration_days: null,
      end_date: null,
      notes: notes?.trim() || 'Paso a Contrato Indefinido',
      created_by: user?.id || null,
    });

    safeRevalidatePath('/personnel');
    safeRevalidatePath(`/personnel/${personnelId}`);
    safeRevalidatePath('/epp');
    return { success: true, error: null };
  } catch (error: any) {
    console.error('Error changing to indefinite contract:', error);
    return { success: false, error: error.message };
  }
}

export async function renewFixedContract(
  personnelId: string,
  startDate: string,
  durationDays: number,
  notes?: string
): Promise<{ success: boolean; error: string | null }> {
  try {
    const auth = await requireActionAuth({ permission: 'managePersonnel' });
    if (!auth.ok) {
      return { success: false, error: auth.error };
    }

    const supabase = await createClient();
    const admin = createAdminClient();

    const endDate = format(addDays(parseISO(startDate), durationDays), 'yyyy-MM-dd');

    // 1. Close previous open history entry if needed
    const { data: openHistories } = await supabase
      // rls-migrated
      .from('personnel_contract_history')
      .select('id')
      .eq('personnel_id', personnelId)
      .is('end_date', null)
      .order('start_date', { ascending: false })
      .limit(1);

    if (openHistories && openHistories.length > 0) {
      await admin
        // rls-migrated
        .from('personnel_contract_history')
        .update({ end_date: startDate })
        .eq('id', openHistories[0].id);
    }

    // 2. Update personnel record
    const { error: updateErr } = await admin
      // rls-migrated
      .from('personnel')
      .update({
        contract_type: 'PLAZO_FIJO',
        contract_start_date: startDate,
        contract_duration_days: durationDays,
        contract_end_date: endDate,
      })
      .eq('id', personnelId);

    if (updateErr) throw updateErr;

    // 3. Insert new fixed contract history entry
    const { data: { user } } = await supabase.auth.getUser();
    // rls-migrated
    await admin.from('personnel_contract_history').insert({
      personnel_id: personnelId,
      contract_type: 'PLAZO_FIJO',
      start_date: startDate,
      duration_days: durationDays,
      end_date: endDate,
      notes: notes?.trim() || `Renovación Plazo Fijo (${durationDays} días)`,
      created_by: user?.id || null,
    });

    safeRevalidatePath('/personnel');
    safeRevalidatePath(`/personnel/${personnelId}`);
    safeRevalidatePath('/epp');
    return { success: true, error: null };
  } catch (error: any) {
    console.error('Error renewing fixed contract:', error);
    return { success: false, error: error.message };
  }
}

export async function getContractHistory(
  personnelId: string
): Promise<{ data: any[]; error: string | null }> {
  try {
    const auth = await requireActionAuth({ permission: 'viewPersonnel' });
    if (!auth.ok) {
      return { data: [], error: auth.error };
    }

    const supabase = await createClient();
    const { data, error } = await supabase
      // rls-migrated
      .from('personnel_contract_history')
      .select('*')
      .eq('personnel_id', personnelId)
      .order('start_date', { ascending: false });

    if (error) throw error;
    return { data: data || [], error: null };
  } catch (error: any) {
    console.error('Error fetching contract history:', error);
    return { data: [], error: error.message };
  }
}

export async function updateContractHistory(
  historyId: string,
  personnelId: string,
  data: {
    contract_type: 'PLAZO_FIJO' | 'INDEFINIDO';
    start_date: string;
    duration_days?: number | null;
    end_date?: string | null;
    notes?: string;
  }
): Promise<{ success: boolean; error: string | null }> {
  try {
    const auth = await requireActionAuth({ permission: 'managePersonnel' });
    if (!auth.ok) {
      return { success: false, error: auth.error };
    }

    const supabase = await createClient();
    const admin = createAdminClient();

    let computedEndDate = data.end_date;
    if (data.contract_type === 'PLAZO_FIJO' && data.start_date && data.duration_days) {
      computedEndDate = format(addDays(parseISO(data.start_date), Number(data.duration_days)), 'yyyy-MM-dd');
    } else if (data.contract_type === 'INDEFINIDO') {
      computedEndDate = null;
      data.duration_days = null;
    }

    // 1. Update history record
    const { error: histErr } = await admin
      // rls-migrated
      .from('personnel_contract_history')
      .update({
        contract_type: data.contract_type,
        start_date: data.start_date,
        duration_days: data.duration_days || null,
        end_date: computedEndDate || null,
        notes: data.notes?.trim() || null,
      })
      .eq('id', historyId);

    if (histErr) throw histErr;

    // 2. Check if this is the latest history record to sync main personnel fields
    const { data: latestHistory } = await supabase
      // rls-migrated
      .from('personnel_contract_history')
      .select('*')
      .eq('personnel_id', personnelId)
      .order('start_date', { ascending: false })
      .limit(1);

    if (latestHistory && latestHistory.length > 0 && latestHistory[0].id === historyId) {
      await admin
        // rls-migrated
        .from('personnel')
        .update({
          contract_type: data.contract_type,
          contract_start_date: data.start_date,
          contract_duration_days: data.duration_days || null,
          contract_end_date: computedEndDate || null,
          indefinite_contract_date: data.contract_type === 'INDEFINIDO' ? data.start_date : null,
        })
        .eq('id', personnelId);
    }

    safeRevalidatePath('/personnel');
    safeRevalidatePath(`/personnel/${personnelId}`);
    safeRevalidatePath(`/personnel/${personnelId}/edit`);
    safeRevalidatePath('/epp');
    return { success: true, error: null };
  } catch (error: any) {
    console.error('Error updating contract history:', error);
    return { success: false, error: error.message };
  }
}

export async function deleteContractHistory(
  historyId: string,
  personnelId: string
): Promise<{ success: boolean; error: string | null }> {
  try {
    const auth = await requireActionAuth({ permission: 'managePersonnel' });
    if (!auth.ok) {
      return { success: false, error: auth.error };
    }

    const supabase = await createClient();
    const admin = createAdminClient();

    // 1. Delete history record
    const { error: delErr } = await admin
      // rls-migrated
      .from('personnel_contract_history')
      .delete()
      .eq('id', historyId);

    if (delErr) throw delErr;

    // 2. Sync personnel record with remaining latest history record (if any)
    const { data: remainingHistories } = await supabase
      // rls-migrated
      .from('personnel_contract_history')
      .select('*')
      .eq('personnel_id', personnelId)
      .order('start_date', { ascending: false })
      .limit(1);

    if (remainingHistories && remainingHistories.length > 0) {
      const latest = remainingHistories[0];
      await admin
        // rls-migrated
        .from('personnel')
        .update({
          contract_type: latest.contract_type,
          contract_start_date: latest.start_date,
          contract_duration_days: latest.duration_days,
          contract_end_date: latest.end_date,
          indefinite_contract_date: latest.contract_type === 'INDEFINIDO' ? latest.start_date : null,
        })
        .eq('id', personnelId);
    }

    safeRevalidatePath('/personnel');
    safeRevalidatePath(`/personnel/${personnelId}`);
    safeRevalidatePath(`/personnel/${personnelId}/edit`);
    safeRevalidatePath('/epp');
    return { success: true, error: null };
  } catch (error: any) {
    console.error('Error deleting contract history:', error);
    return { success: false, error: error.message };
  }
}


