import { NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import nodemailer from 'nodemailer';
import { Resend } from 'resend';

export const runtime = 'nodejs';

export async function GET(request: Request) {
  // 1. Authorization check (skip if CRON_SECRET not configured)
  const cronSecret = process.env.CRON_SECRET;
  if (cronSecret) {
    const authHeader = request.headers.get('authorization');
    if (authHeader !== `Bearer ${cronSecret}`) {
      return new NextResponse('Unauthorized', { status: 401 });
    }
  }

  const supabase = createAdminClient();

  try {
    // 2. Fetch configured email recipients and resend_api_key from settings
    const { data: settingsData, error: settingsError } = await supabase
      .from('system_settings')
      .select('key, value')
      .in('key', ['email_recipients', 'resend_api_key']);

    if (settingsError) throw settingsError;

    const emailRecipientsRaw = settingsData?.find(s => s.key === 'email_recipients')?.value || '';
    const emailRecipients = emailRecipientsRaw
      .split(',')
      .map((email: string) => email.trim())
      .filter((email: string) => email.length > 0 && email.includes('@'));

    if (emailRecipients.length === 0) {
      console.log('No valid email recipients configured. Skipping email.');
      return NextResponse.json({ success: true, message: 'No recipients configured' });
    }

    // 3. Determine target date: use ?date= query param for testing, otherwise yesterday in Chile
    const url = new URL(request.url);
    const dateParam = url.searchParams.get('date');
    let targetDateStr: string;
    
    if (dateParam && /^\d{4}-\d{2}-\d{2}$/.test(dateParam)) {
      targetDateStr = dateParam;
    } else {
      const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
      targetDateStr = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Santiago',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
      }).format(yesterday);
    }

    // 4. Fetch absent assignments (excluding extra shifts)
    const { data: absences, error: queryError } = await supabase
      .from('shift_assignments')
      .select(`
        id,
        date,
        attendance_status,
        attendance_comment,
        attendance_updated_by,
        personnel:personnel!inner(
          first_name,
          last_name_father,
          company:companies(name)
        ),
        shift:shifts(name, start_time, end_time),
        area:areas(name),
        position:positions(name)
      `)
      .eq('date', targetDateStr)
      .eq('attendance_status', 'absent')
      .eq('is_extra', false);

    if (queryError) throw queryError;

    // 5. Build formatted date for the email
    const formattedDate = new Intl.DateTimeFormat('es-CL', {
      timeZone: 'America/Santiago',
      dateStyle: 'long'
    }).format(new Date(targetDateStr + 'T12:00:00'));

    const absenceCount = absences?.length || 0;

    // 5b. Resumen operacional GeoVictoria (incluye jornadas nocturnas finalizadas)
    const [{ data: attRows }, { data: extRows }, { data: pendingAlertsRows }] = await Promise.all([
      supabase
        .from('attendance_records')
        .select('status, tardiness_minutes, approved_overtime_minutes, geofence_status, early_exit_minutes, early_exit_authorized, crosses_midnight, incident_status')
        .eq('operational_date', targetDateStr),
      supabase
        .from('service_extensions')
        .select('id, status')
        .eq('extension_date', targetDateStr),
      supabase
        .from('attendance_alerts')
        .select('id')
        .eq('status', 'pending_no_supervisor'),
    ]);

    const attList = attRows || [];
    const opSummary = {
      realPresent: attList.filter((r: any) => ['present', 'late', 'early_exit'].includes(r.status)).length,
      tardinessCount: attList.filter((r: any) => r.tardiness_minutes >= 1).length,
      tardinessMin: attList.reduce((a: number, r: any) => a + Number(r.tardiness_minutes || 0), 0),
      overtimeMin: attList.reduce((a: number, r: any) => a + Number(r.approved_overtime_minutes || 0), 0),
      missingPunches: attList.filter((r: any) => ['missing_entry', 'missing_exit', 'missing_both'].includes(r.status)).length,
      outsideGeofence: attList.filter((r: any) => r.geofence_status === 'outside_geofence').length,
      earlyExits: attList.filter((r: any) => r.early_exit_minutes > 0 && !r.early_exit_authorized).length,
      absencesGv: attList.filter((r: any) => r.status === 'absent').length,
      nightShiftsCompleted: attList.filter((r: any) => r.crosses_midnight && ['present', 'late', 'early_exit'].includes(r.status)).length,
      pendingIncidents: attList.filter(
        (r: any) =>
          ['missing_entry', 'missing_exit', 'missing_both', 'absent', 'early_exit'].includes(r.status) &&
          !['admin_resolved', 'dismissed'].includes(r.incident_status)
      ).length,
      pendingExtensions: (extRows || []).filter((e: any) => e.status === 'pending_supervisor').length,
      pendingAlerts: (pendingAlertsRows || []).length,
    };

    const summaryHtmlBlock = `
      <div style="margin: 24px 0; padding: 16px; border-radius: 12px; background-color: #f8fafc; border: 1px solid #e2e8f0; text-align: left;">
        <h3 style="margin: 0 0 10px 0; font-size: 14px; color: #0f172a; text-transform: uppercase;">Resumen Operacional GeoVictoria (${targetDateStr})</h3>
        <table style="width: 100%; border-collapse: collapse; font-size: 12px; color: #334155;">
          <tr>
            <td style="padding: 4px 0;"><strong>Asistencia real:</strong> ${opSummary.realPresent}</td>
            <td style="padding: 4px 0;"><strong>Turnos nocturnos finalizados:</strong> ${opSummary.nightShiftsCompleted}</td>
          </tr>
          <tr>
            <td style="padding: 4px 0;"><strong>Atrasos:</strong> ${opSummary.tardinessCount} (${opSummary.tardinessMin} min)</td>
            <td style="padding: 4px 0;"><strong>Horas extraordinarias:</strong> ${opSummary.overtimeMin} min</td>
          </tr>
          <tr>
            <td style="padding: 4px 0;"><strong>Marcaciones faltantes:</strong> ${opSummary.missingPunches}</td>
            <td style="padding: 4px 0;"><strong>Fuera de geocerca:</strong> ${opSummary.outsideGeofence}</td>
          </tr>
          <tr>
            <td style="padding: 4px 0;"><strong>Salidas anticipadas (sin aut.):</strong> ${opSummary.earlyExits}</td>
            <td style="padding: 4px 0;"><strong>Inasistencias (control):</strong> ${opSummary.absencesGv}</td>
          </tr>
          <tr>
            <td style="padding: 4px 0;"><strong>Incidencias pendientes:</strong> ${opSummary.pendingIncidents} (alertas sin sup.: ${opSummary.pendingAlerts})</td>
            <td style="padding: 4px 0;"><strong>Extensiones pendientes:</strong> ${opSummary.pendingExtensions}</td>
          </tr>
        </table>
        <p style="margin: 10px 0 0 0; font-size: 11px; color: #64748b;">
          <em>Nota: Este informe diario es exclusivamente informativo y preliminar; no constituye cierre definitivo de asistencia.</em>
        </p>
      </div>
    `;

    let emailHtml: string;

    if (absenceCount === 0) {
      // ---- No absences: send positive confirmation ----
      emailHtml = `
        <!DOCTYPE html>
        <html>
        <head><meta charset="utf-8"><title>Reporte de Ausencias</title></head>
        <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #f8fafc; margin: 0; padding: 40px 20px; color: #334155;">
          <div style="max-width: 600px; margin: 0 auto; background-color: #ffffff; border-radius: 16px; overflow: hidden; border: 1px solid #e2e8f0; box-shadow: 0 4px 6px -1px rgb(0 0 0 / 0.05);">
            <div style="background: linear-gradient(135deg, #16a34a 0%, #22c55e 100%); padding: 32px 24px; text-align: center;">
              <h1 style="color: #ffffff; margin: 0; font-size: 24px; font-weight: 800;">Reporte Diario de Ausencias</h1>
              <p style="color: #dcfce7; margin: 8px 0 0 0; font-size: 14px; font-weight: 500;">${formattedDate}</p>
            </div>
            <div style="padding: 48px 24px; text-align: center;">
              <div style="font-size: 64px; margin-bottom: 16px;">&#9989;</div>
              <h2 style="color: #16a34a; margin: 0 0 8px 0; font-size: 22px; font-weight: 700;">Sin inasistencias</h2>
              <p style="color: #64748b; margin: 0; font-size: 15px; line-height: 1.6;">
                No se reportaron inasistencias el d&iacute;a <strong>${formattedDate}</strong>.<br/>
                Toda la dotaci&oacute;n planificada se present&oacute; correctamente.
              </p>
              ${summaryHtmlBlock}
            </div>
            <div style="background-color: #f8fafc; padding: 20px; text-align: center; border-top: 1px solid #e2e8f0; font-size: 11px; color: #94a3b8;">
              <p style="margin: 0;">Este es un correo autom&aacute;tico generado por HRM Roster Manager.</p>
              <p style="margin: 4px 0 0 0;">Minerquim Log&iacute;stica Aeropuerto &copy; ${new Date().getFullYear()}</p>
            </div>
          </div>
        </body>
        </html>
      `;
    } else {
      // ---- Has absences: build the table ----

      // 6. Fetch names of supervisors who updated the attendance
      const supervisorIds = Array.from(new Set(
        absences!.map(a => a.attendance_updated_by).filter(Boolean)
      )) as string[];

      const supervisorMap = new Map<string, string>();
      if (supervisorIds.length > 0) {
        const { data: supervisors, error: supError } = await supabase
          .from('personnel')
          .select('id, first_name, last_name_father')
          .in('id', supervisorIds);
        
        if (!supError && supervisors) {
          supervisors.forEach(s => {
            supervisorMap.set(s.id, `${s.first_name} ${s.last_name_father}`.trim() || 'Desconocido');
          });
        }
      }

      // 7. Build table rows
      const tableRows = absences!.map(a => {
        const p = a.personnel as any;
        const sh = a.shift as any;
        const ar = a.area as any;
        const pos = a.position as any;

        const employeeName = p ? `${p.first_name} ${p.last_name_father}` : 'Desconocido';
        const companyName = p?.company ? p.company.name : 'N/A';
        const areaName = ar ? ar.name : 'N/A';
        const positionName = pos ? pos.name : 'N/A';
        const shiftName = sh ? `${sh.name} (${sh.start_time.substring(0, 5)} - ${sh.end_time.substring(0, 5)})` : 'N/A';
        
        const supervisorName = a.attendance_updated_by ? (supervisorMap.get(a.attendance_updated_by) || 'Desconocido') : 'No registrado';
        const comment = a.attendance_comment || 'sin motivo';

        return `
          <tr style="border-bottom: 1px solid #e2e8f0;">
            <td style="padding: 12px; font-weight: bold; color: #1e293b;">${employeeName}</td>
            <td style="padding: 12px; color: #475569;">${companyName}</td>
            <td style="padding: 12px; color: #475569;">${areaName} / ${positionName}</td>
            <td style="padding: 12px; color: #0f766e; font-weight: 500;">${shiftName}</td>
            <td style="padding: 12px; color: #475569;">${supervisorName}</td>
            <td style="padding: 12px; color: #b91c1c; font-style: italic; background-color: #fef2f2;">${comment}</td>
          </tr>
        `;
      }).join('');

      emailHtml = `
        <!DOCTYPE html>
        <html>
        <head><meta charset="utf-8"><title>Reporte de Ausencias</title></head>
        <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #f8fafc; margin: 0; padding: 40px 20px; color: #334155;">
          <div style="max-width: 800px; margin: 0 auto; background-color: #ffffff; border-radius: 16px; overflow: hidden; border: 1px solid #e2e8f0; box-shadow: 0 4px 6px -1px rgb(0 0 0 / 0.05);">
            <div style="background: linear-gradient(135deg, #0f766e 0%, #0d9488 100%); padding: 32px 24px; text-align: center;">
              <h1 style="color: #ffffff; margin: 0; font-size: 24px; font-weight: 800; letter-spacing: -0.025em;">Reporte Diario de Ausencias</h1>
              <p style="color: #ccfbf1; margin: 8px 0 0 0; font-size: 14px; font-weight: 500;">${formattedDate}</p>
            </div>
            <div style="padding: 32px 24px;">
              <p style="margin: 0 0 20px 0; font-size: 15px; line-height: 1.6; color: #475569;">
                Se reportaron las siguientes inasistencias el d&iacute;a <strong>${formattedDate}</strong>:
              </p>
              <div style="overflow-x: auto;">
                <table style="width: 100%; border-collapse: collapse; text-align: left; font-size: 13px;">
                  <thead>
                    <tr style="background-color: #f1f5f9; border-bottom: 2px solid #e2e8f0;">
                      <th style="padding: 12px; font-weight: 800; text-transform: uppercase; color: #475569;">Colaborador</th>
                      <th style="padding: 12px; font-weight: 800; text-transform: uppercase; color: #475569;">Empresa</th>
                      <th style="padding: 12px; font-weight: 800; text-transform: uppercase; color: #475569;">&Aacute;rea / Cargo</th>
                      <th style="padding: 12px; font-weight: 800; text-transform: uppercase; color: #475569;">Turno</th>
                      <th style="padding: 12px; font-weight: 800; text-transform: uppercase; color: #475569;">Supervisor</th>
                      <th style="padding: 12px; font-weight: 800; text-transform: uppercase; background-color: #fee2e2; color: #991b1b;">Observaci&oacute;n</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${tableRows}
                  </tbody>
                </table>
              </div>
              ${summaryHtmlBlock}
            </div>
            <div style="background-color: #f8fafc; padding: 20px; text-align: center; border-top: 1px solid #e2e8f0; font-size: 11px; color: #94a3b8;">
              <p style="margin: 0;">Este es un correo autom&aacute;tico generado por HRM Roster Manager.</p>
              <p style="margin: 4px 0 0 0;">Minerquim Log&iacute;stica Aeropuerto &copy; ${new Date().getFullYear()}</p>
            </div>
          </div>
        </body>
        </html>
      `;
    }

    const emailSubject = absenceCount > 0
      ? `[Asistencia y Ausencias] Informe Diario - ${targetDateStr}`
      : `[Asistencia y Ausencias] ✅ Sin inasistencias - ${targetDateStr}`;

    let sentInfo: any = null;
    let successfulTransport = '';

    // 8. Primary method: Resend API (via verified domain notificaciones.minerquim.cl)
    const resendApiKey = process.env.RESEND_API_KEY || settingsData?.find(s => s.key === 'resend_api_key')?.value;
    if (resendApiKey) {
      try {
        console.log('[Absences Cron] Attempting email send via Resend API...');
        const resend = new Resend(resendApiKey);
        const { data: resendData, error: resendError } = await resend.emails.send({
          from: 'HRM Roster Manager <no-reply@notificaciones.minerquim.cl>',
          replyTo: 'no-reply@minerquim.cl',
          to: emailRecipients,
          subject: emailSubject,
          html: emailHtml,
        });

        if (!resendError && resendData?.id) {
          sentInfo = { messageId: resendData.id };
          successfulTransport = 'Resend API (notificaciones.minerquim.cl)';
          console.log('[Absences Cron] Email sent successfully via Resend:', resendData.id);
        } else {
          console.warn('[Absences Cron] Resend returned error, will fallback to SMTP:', resendError);
        }
      } catch (rErr: any) {
        console.warn('[Absences Cron] Resend exception, will fallback to SMTP:', rErr.message);
      }
    }

    // 9. Fallback method: SMTP across ports and hostnames
    if (!sentInfo) {
      const configs = [
        {
          name: 'rack23.miwebdns.net:587 (STARTTLS)',
          host: 'rack23.miwebdns.net',
          port: 587,
          secure: false,
          auth: { user: 'no-reply@minerquim.cl', pass: 'Empresa_1000' },
          tls: { rejectUnauthorized: false },
          authMethod: 'LOGIN',
          connectionTimeout: 10000,
        },
        {
          name: 'mail.minerquim.cl:587 (STARTTLS)',
          host: 'mail.minerquim.cl',
          port: 587,
          secure: false,
          auth: { user: 'no-reply@minerquim.cl', pass: 'Empresa_1000' },
          tls: { rejectUnauthorized: false },
          authMethod: 'LOGIN',
          connectionTimeout: 10000,
        },
        {
          name: 'rack23.miwebdns.net:465 (SSL)',
          host: 'rack23.miwebdns.net',
          port: 465,
          secure: true,
          auth: { user: 'no-reply@minerquim.cl', pass: 'Empresa_1000' },
          tls: { rejectUnauthorized: false },
          authMethod: 'LOGIN',
          connectionTimeout: 10000,
        },
        {
          name: 'mail.minerquim.cl:465 (SSL)',
          host: 'mail.minerquim.cl',
          port: 465,
          secure: true,
          auth: { user: 'no-reply@minerquim.cl', pass: 'Empresa_1000' },
          tls: { rejectUnauthorized: false },
          connectionTimeout: 10000,
        },
      ];

      const mailOptions = {
        from: '"HRM Roster Manager" <no-reply@minerquim.cl>',
        to: emailRecipients,
        subject: emailSubject,
        html: emailHtml,
      };

      const failureLog: string[] = [];

      for (const config of configs) {
        try {
          console.log(`[Absences Cron] Trying transport: ${config.name}...`);
          const transporter = nodemailer.createTransport(config as any);
          sentInfo = await transporter.sendMail(mailOptions);
          successfulTransport = config.name;
          console.log(`[Absences Cron] Email sent successfully via ${config.name}:`, sentInfo.messageId);
          break;
        } catch (err: any) {
          console.warn(`[Absences Cron] Failed via ${config.name}:`, err.message);
          failureLog.push(`${config.name} (${err.message})`);
        }
      }

      if (!sentInfo) {
        throw new Error(`All transports failed (Resend + SMTP): ${failureLog.join(' | ')}`);
      }
    }

    return NextResponse.json({
      success: true,
      message: 'Email sent successfully',
      transport: successfulTransport,
      recipients: emailRecipients.length,
      absences: absenceCount,
      messageId: sentInfo.messageId
    });

  } catch (error: any) {
    console.error('Absences cron email alert job failed:', error);
    return NextResponse.json(
      { success: false, error: error.message || 'Internal Server Error' }, 
      { status: 500 }
    );
  }
}
