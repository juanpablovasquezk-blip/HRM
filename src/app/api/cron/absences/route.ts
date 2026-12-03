import { NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import nodemailer from 'nodemailer';
import { Resend } from 'resend';
import {
  buildDailyOperationalReportData,
  evaluateDailyReportSchedule,
  renderDailyOperationalReportHtml,
} from '@/lib/attendance/daily-report';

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
    // 2. Fetch schedule settings, resend_api_key, and active daily_report_recipients
    const [{ data: settingsData, error: settingsError }, { data: recipientRows }] = await Promise.all([
      supabase
        .from('system_settings')
        .select('key, value')
        .in('key', [
          'resend_api_key',
          'daily_report_send_time',
          'daily_report_timezone',
          'daily_report_enabled',
        ]),
      supabase
        .from('daily_report_recipients')
        .select('email, full_name, role_group, is_active')
        .eq('is_active', true),
    ]);

    if (settingsError) throw settingsError;

    const url = new URL(request.url);
    const dateParam = url.searchParams.get('date');
    const previewOnly = url.searchParams.get('preview') === 'true';
    const forceSend = url.searchParams.get('force') === 'true';

    const configuredTime = settingsData?.find((s) => s.key === 'daily_report_send_time')?.value || '08:00';
    const configuredTimezone = settingsData?.find((s) => s.key === 'daily_report_timezone')?.value || 'America/Santiago';
    const reportEnabled = (settingsData?.find((s) => s.key === 'daily_report_enabled')?.value ?? 'true') !== 'false';

    if (!previewOnly && !forceSend) {
      if (!reportEnabled) {
        return NextResponse.json({ success: true, skipped: true, reason: 'Informe diario deshabilitado en Ajustes.' });
      }
      const sched = evaluateDailyReportSchedule({
        configuredTime,
        timezone: configuredTimezone,
      });
      if (!sched.isDue) {
        return NextResponse.json({
          success: true,
          skipped: true,
          reason: `Horario configurado ${sched.configuredTime} (${sched.timezone}) aún no alcanzado (hora actual: ${sched.localTime}).`,
        });
      }
    }

    const emailRecipients = ((recipientRows || []) as Array<{ email: string }>)
      .map((r) => String(r.email || '').trim())
      .filter((email) => email.length > 0 && email.includes('@'));

    if (!previewOnly && emailRecipients.length === 0) {
      return NextResponse.json({
        success: true,
        skipped: true,
        message: 'Sin destinatarios activos configurados en Ajustes → Notificaciones e Informes.',
      });
    }

    // 3. Determine target date: use ?date= query param for testing/preview, otherwise yesterday in America/Santiago
    let targetDateStr: string;

    if (dateParam && /^\d{4}-\d{2}-\d{2}$/.test(dateParam)) {
      targetDateStr = dateParam;
    } else {
      const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
      targetDateStr = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Santiago',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(yesterday);
    }

    // 4. Prevent duplicate sends for the same targetDate (unless preview or force)
    if (!previewOnly && !forceSend) {
      const { data: existingRuns } = await supabase
        .from('geovictoria_sync_runs')
        .select('id, summary_json')
        .eq('run_type', 'daily_operational_report')
        .eq('status', 'success')
        .order('started_at', { ascending: false })
        .limit(15);

      const alreadySent = (existingRuns || []).some(
        (r: { summary_json?: Record<string, unknown> | null }) => r.summary_json?.targetDate === targetDateStr
      );
      if (alreadySent) {
        return NextResponse.json({
          success: true,
          skipped: true,
          reason: `Informe diario ya enviado previamente para ${targetDateStr}`,
          targetDate: targetDateStr,
        });
      }
    }

    // 5. Build unified Operational & Attendance Report
    const reportData = await buildDailyOperationalReportData(supabase, targetDateStr);
    const emailHtml = renderDailyOperationalReportHtml(reportData);
    const absenceCount = reportData.executiveSummary.unexcusedAbsences;

    if (previewOnly) {
      return new NextResponse(emailHtml, {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      });
    }

    const emailSubject = `[Gestión Operacional y Asistencia] Informe Diario - ${targetDateStr}`;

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

    await supabase
      .from('geovictoria_sync_runs')
      .insert({
        run_type: 'daily_operational_report',
        status: 'success',
        started_at: new Date().toISOString(),
        finished_at: new Date().toISOString(),
        summary_json: {
          targetDate: targetDateStr,
          transport: successfulTransport,
          recipients: emailRecipients.length,
          messageId: sentInfo.messageId,
        },
      })
      .then(() => undefined, () => undefined);

    return NextResponse.json({
      success: true,
      message: 'Email sent successfully',
      transport: successfulTransport,
      recipients: emailRecipients.length,
      absences: absenceCount,
      messageId: sentInfo.messageId,
    });

  } catch (error: any) {
    console.error('Absences cron email alert job failed:', error);
    return NextResponse.json(
      { success: false, error: error.message || 'Internal Server Error' }, 
      { status: 500 }
    );
  }
}
