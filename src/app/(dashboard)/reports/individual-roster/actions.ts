'use server';

import { createClient } from '@/lib/supabase/server';
import { requireActionAuth } from '@/lib/auth/action-guard';
import { privilegedClient } from '@/lib/auth/privileged';
import { getOperationalPerson } from '@/lib/operational/personnel';
import { sendWhatsAppMedia } from '@/lib/ultramsg';
import { SIGNED_URL_TTL_OPERATIONAL_SECONDS } from '@/lib/storage/signed-url-core';
import { reportDeps } from '../report-deps';
import { fetchIndividualRoster } from '../report-queries';

export async function getIndividualRoster(personnelId: string, startDate: string, endDate: string): Promise<{
  error?: string;
  personnel?: any;
  assignments?: any[];
  leaves?: any[];
  auditLogs?: any[];
  startDate?: string;
  endDate?: string;
}> {
  const auth = await requireActionAuth({ permission: 'viewReports' });
  if (!auth.ok) return { error: auth.error };

  const supabase = await createClient();
  // rls-migrated: proyecciones operacionales de personal y ausencias + consultas separadas vía report-queries
  return fetchIndividualRoster(supabase, reportDeps, personnelId, startDate, endDate);
}

export async function sendRosterWhatsApp(
  personnelId: string,
  base64Image: string,
  startDate: string,
  endDate: string
) {
  try {
    const auth = await requireActionAuth({ permission: 'viewReports' });
    if (!auth.ok) {
      return { success: false, error: auth.error };
    }

    const supabase = await createClient();

    // 1. Fetch Personnel Info via proyección operacional (cliente de usuario)
    const personnel = await getOperationalPerson(supabase, personnelId);

    if (!personnel) {
      return { success: false, error: 'Trabajador no encontrado' };
    }

    if (!personnel.phone || !personnel.phone.trim()) {
      return { success: false, error: `El trabajador ${personnel.first_name} ${personnel.last_name_father} no tiene un teléfono registrado.` };
    }

    const storageClient = privilegedClient(auth, 'subir imagen temporal de roster para WhatsApp');

    // 2. Clean base64 header and convert to Buffer
    const base64Data = base64Image.replace(/^data:image\/\w+;base64,/, '');
    const buffer = Buffer.from(base64Data, 'base64');

    const bucketName = 'documents';
    const fileName = `roster_shares/roster_${personnelId}_${Date.now()}.png`;

    // 3. Upload file to storage
    const { error: uploadError } = await storageClient.storage
      .from(bucketName)
      .upload(fileName, buffer, {
        contentType: 'image/png',
        upsert: true
      });

    if (uploadError) {
      console.error('[STORAGE-UPLOAD-ERROR]', uploadError);
      return { success: false, error: `Error al subir imagen: ${uploadError.message}` };
    }

    // 4. URL firmada de corta duración (600 s) para que UltraMsg descargue la imagen al enviar. No se persiste.
    const { data: signedData, error: signError } = await storageClient.storage
      .from(bucketName)
      .createSignedUrl(fileName, SIGNED_URL_TTL_OPERATIONAL_SECONDS);

    if (signError || !signedData?.signedUrl) {
      await storageClient.storage.from(bucketName).remove([fileName]);
      return { success: false, error: `Error al generar enlace de imagen: ${signError?.message || 'URL vacía'}` };
    }

    // 5. Clean phone number for UltraMsg (digits only, Chile 56 prefix)
    let cleanPhone = personnel.phone.replace(/\D/g, '');
    if (cleanPhone.length === 9 && cleanPhone.startsWith('9')) {
      cleanPhone = '56' + cleanPhone;
    } else if (cleanPhone.length === 8) {
      cleanPhone = '569' + cleanPhone;
    }

    const platformUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://hrm.minerquim.cl';
    const message = `Su rol está disponible en la plataforma\n\nAcceda aquí: ${platformUrl}\n\n*Este es un mensaje automático. No lo responda. Si tiene alguna duda comuníquese con su supervisor.*`;

    const res = await sendWhatsAppMedia(cleanPhone, signedData.signedUrl, message);

    // 6. Delete file from storage asynchronously after 5 minutes
    setTimeout(async () => {
      try {
        await storageClient.storage.from(bucketName).remove([fileName]);
      } catch (e) {
        console.error('[ULTRAMSG-CLEANUP] Exception:', e);
      }
    }, 300000);

    if (!res.success) {
      return { success: false, error: `Error WhatsApp: ${res.error}` };
    }

    return { success: true };
  } catch (error: any) {
    console.error('[sendRosterWhatsApp] Error:', error);
    return { success: false, error: error.message || 'Error interno del servidor' };
  }
}
