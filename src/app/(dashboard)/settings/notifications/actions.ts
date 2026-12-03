'use server';

import { revalidatePath } from 'next/cache';
import { requireActionAuth } from '@/lib/auth/action-guard';
import { createAdminClient } from '@/lib/supabase/admin';
import {
  buildDailyOperationalReportData,
  renderDailyOperationalReportHtml,
} from '@/lib/attendance/daily-report';
import {
  savePositionPoliciesService,
  type PositionAttendancePolicy,
} from '@/lib/attendance/position-policies';

export async function addDailyReportRecipientAction(params: {
  email: string;
  fullName: string;
  roleGroup: 'gerente_operaciones' | 'supervisor_autorizado' | 'gerencia_general' | 'otro';
  notes?: string;
}) {
  const auth = await requireActionAuth({ roles: ['ADMIN'] });
  if (!auth.ok) return { success: false, error: auth.error };

  const cleanEmail = params.email.trim().toLowerCase();
  const cleanName = params.fullName.trim();
  if (!cleanEmail.includes('@') || !cleanName) {
    return { success: false, error: 'Debe ingresar nombre completo y correo válido.' };
  }

  const admin = createAdminClient();
  const { data, error } = await admin
    .from('daily_report_recipients')
    .insert({
      email: cleanEmail,
      full_name: cleanName,
      role_group: params.roleGroup,
      is_active: true,
      notes: params.notes?.trim() || null,
      created_by: auth.userId,
    })
    .select('*')
    .single();

  if (error) return { success: false, error: error.message };

  revalidatePath('/settings/notifications');
  return { success: true, recipient: data };
}

export async function toggleDailyReportRecipientAction(params: {
  id: string;
  isActive: boolean;
}) {
  const auth = await requireActionAuth({ roles: ['ADMIN'] });
  if (!auth.ok) return { success: false, error: auth.error };

  const admin = createAdminClient();
  const { error } = await admin
    .from('daily_report_recipients')
    .update({ is_active: params.isActive, updated_at: new Date().toISOString() })
    .eq('id', params.id);

  if (error) return { success: false, error: error.message };

  revalidatePath('/settings/notifications');
  return { success: true };
}

export async function deleteDailyReportRecipientAction(params: { id: string }) {
  const auth = await requireActionAuth({ roles: ['ADMIN'] });
  if (!auth.ok) return { success: false, error: auth.error };

  const admin = createAdminClient();
  const { error } = await admin
    .from('daily_report_recipients')
    .delete()
    .eq('id', params.id);

  if (error) return { success: false, error: error.message };

  revalidatePath('/settings/notifications');
  return { success: true };
}

export async function saveDailyReportScheduleAction(params: {
  sendTime: string;
  timezone: string;
  enabled: boolean;
  extensionToleranceMinutes?: number;
}) {
  const auth = await requireActionAuth({ roles: ['ADMIN'] });
  if (!auth.ok) return { success: false, error: auth.error };

  if (!/^\d{2}:\d{2}$/.test(params.sendTime)) {
    return { success: false, error: 'La hora de envío debe tener formato HH:mm (ej. 08:00).' };
  }

  const tol = Math.max(0, Math.min(240, Math.round(Number(params.extensionToleranceMinutes ?? 30))));
  const admin = createAdminClient();
  const now = new Date().toISOString();
  const entries = [
    { key: 'daily_report_send_time', value: params.sendTime, updated_at: now },
    { key: 'daily_report_timezone', value: params.timezone || 'America/Santiago', updated_at: now },
    { key: 'daily_report_enabled', value: params.enabled ? 'true' : 'false', updated_at: now },
    { key: 'daily_report_extension_tolerance_minutes', value: String(tol), updated_at: now },
  ];

  const { error } = await admin
    .from('system_settings')
    .upsert(entries, { onConflict: 'key' });

  if (error) return { success: false, error: error.message };

  revalidatePath('/settings/notifications');
  return { success: true };
}

export async function previewDailyReportFromSettingsAction(targetDate: string) {
  const auth = await requireActionAuth({ roles: ['ADMIN'] });
  if (!auth.ok) return { success: false, error: auth.error };

  if (!/^\d{4}-\d{2}-\d{2}$/.test(targetDate)) {
    return { success: false, error: 'Fecha inválida.' };
  }

  const admin = createAdminClient();
  const report = await buildDailyOperationalReportData(admin, targetDate);
  const html = renderDailyOperationalReportHtml(report);
  return { success: true, html };
}

export async function savePositionPoliciesAction(policies: PositionAttendancePolicy[]) {
  const auth = await requireActionAuth({ roles: ['ADMIN'] });
  if (!auth.ok) return { success: false, error: auth.error };

  const admin = createAdminClient();
  const res = await savePositionPoliciesService(admin, {
    policies,
    actorUserId: auth.userId,
    actorRole: auth.role || 'USER',
  });
  if (res.success) {
    revalidatePath('/settings/notifications');
    revalidatePath('/attendance');
    revalidatePath('/disciplinary');
  }
  return res;
}
