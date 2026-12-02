import crypto from 'node:crypto';
import https from 'node:https';
import { cleanGeoVictoriaRut } from './export-utils';

const DEFAULT_APIV3_URL = 'https://apiv3.geovictoria.com';
const DEFAULT_CUSTOMERAPI_URL = 'https://customerapi.geovictoria.com';
const TOKEN_TTL_MS = 4 * 60 * 60 * 1000 + 30 * 60 * 1000; // 4h30m (GeoVictoria token expires at 5h)

export interface GeoVictoriaCredentials {
  consumerKey: string;
  consumerSecret: string;
  apiV3Url?: string;
  customerApiUrl?: string;
}

export interface GeoVictoriaApiResponse<T = unknown> {
  ok: boolean;
  status: number;
  elapsedMs: number;
  data: T | null;
  rawPreview: string;
  error?: string;
}

export interface GeoVictoriaUser {
  Identifier?: string;
  Id?: string | number;
  Email?: string;
  Enabled?: number | boolean | string;
  GroupIdentifier?: string;
  Name?: string;
  LastName?: string;
  [key: string]: unknown;
}

export interface GeoVictoriaShiftItem {
  ID_SHIFT?: string;
  DESCRIPTION?: string;
  TYPE_SHIFT?: string;
  START_HOUR?: string;
  END_HOUR?: string;
  BREAK_MINUTES?: number | string;
  EXTERNAL_SHIFT_ID?: string | number;
  [key: string]: unknown;
}

export interface GeoVictoriaTimeOffType {
  Id?: string;
  TranslatedDescription?: string;
  Description?: string;
  IsPayable?: boolean;
  [key: string]: unknown;
}

export interface GeoVictoriaPunchRaw {
  Type?: string;
  Date?: string;
  Origin?: string;
  GroupDescription?: string;
  UploadDate?: string;
  ShiftPunchType?: string;
  UserIdentifier?: string;
  AssignedInBook?: boolean;
  BoxSn?: string | null;
  IdTask?: string | number | null;
  IdProject?: string | number | null;
  PunchId?: string | number | null;
  Checksum?: string | null;
  Latitude?: string | number | null;
  Longitude?: string | number | null;
  Accuracy?: string | number | null;
  gps_latitude?: number | null;
  gps_longitude?: number | null;
  GeofenceStatus?: string | null;
  [key: string]: unknown;
}

export interface GeoVictoriaApiCallMeta {
  endpoint: string;
  isAuth: boolean;
  isRetry: boolean;
  ok: boolean;
  status: number;
}

export interface GeoVictoriaTimeOffRaw {
  Id?: string;
  TimeOffTypeId?: string;
  Description?: string;
  Starts?: string;
  Ends?: string;
  TimeOffTypeDescription?: string;
  TimeOffOrigin?: string;
  UserIdentifier?: string;
  StartTime?: string | null;
  EndTime?: string | null;
  AmountHours?: number | null;
  [key: string]: unknown;
}

export interface GeoVictoriaAttendanceBookResponse {
  Users?: Array<{
    Id?: string | number;
    Identifier?: string;
    Enabled?: boolean | number;
    GroupDescription?: string;
    PlannedInterval?: Array<{
      Date?: string;
      Shifts?: Array<{
        Id?: string;
        ShiftDisplay?: string;
        Begins?: string;
        Ends?: string;
        StartTime?: string;
        ExitTime?: string;
        BreakMinutes?: number;
        [key: string]: unknown;
      }>;
      Punches?: GeoVictoriaPunchRaw[];
      TimeOffs?: GeoVictoriaTimeOffRaw[];
      WorkedHours?: string | number;
      Absent?: boolean;
      Holiday?: boolean;
      [key: string]: unknown;
    }>;
    [key: string]: unknown;
  }>;
  [key: string]: unknown;
}

let cachedBearer: { token: string; expiresAt: number; keyHash: string } | null = null;
const requestTimestamps: number[] = [];

export function normalizeGeoVictoriaIdentifier(rut: string | null | undefined): string {
  return cleanGeoVictoriaRut(rut).replace(/\s+/g, '').toUpperCase();
}

export function formatGeoVictoriaTimestamp(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Santiago',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(date);

  const get = (type: string) => parts.find((p) => p.type === type)?.value || '00';
  const hour = get('hour') === '24' ? '00' : get('hour');
  return `${get('year')}${get('month')}${get('day')}${hour}${get('minute')}${get('second')}`;
}

export function resolveEnvCredentials(): GeoVictoriaCredentials | null {
  const consumerKey = process.env.GEOVICTORIA_CONSUMER_KEY?.trim();
  const consumerSecret = process.env.GEOVICTORIA_CONSUMER_SECRET?.trim();
  if (!consumerKey || !consumerSecret) return null;

  const apiV3Url = (process.env.GEOVICTORIA_APIV3_URL || DEFAULT_APIV3_URL).replace(/\/+$/, '');
  const customerApiUrl = (process.env.GEOVICTORIA_CUSTOMERAPI_URL || DEFAULT_CUSTOMERAPI_URL).replace(/\/+$/, '');

  if (!apiV3Url.startsWith('https://') || !customerApiUrl.startsWith('https://')) {
    throw new Error('Las URLs de GeoVictoria deben utilizar HTTPS.');
  }

  return { consumerKey, consumerSecret, apiV3Url, customerApiUrl };
}

function percentEncode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

export function buildOAuth1Header(
  method: string,
  fullUrl: string,
  consumerKey: string,
  consumerSecret: string
): string {
  const urlObj = new URL(fullUrl);
  const baseUrl = `${urlObj.origin}${urlObj.pathname}`;
  const oauthParams: Record<string, string> = {
    oauth_consumer_key: consumerKey,
    oauth_nonce: crypto.randomBytes(16).toString('hex'),
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: Math.floor(Date.now() / 1000).toString(),
    oauth_version: '1.0',
  };

  const allParams: Array<[string, string]> = [];
  for (const [k, v] of urlObj.searchParams.entries()) {
    allParams.push([percentEncode(k), percentEncode(v)]);
  }
  for (const [k, v] of Object.entries(oauthParams)) {
    allParams.push([percentEncode(k), percentEncode(v)]);
  }

  allParams.sort((a, b) =>
    a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1
  );

  const paramString = allParams.map(([k, v]) => `${k}=${v}`).join('&');
  const signatureBase = `${method.toUpperCase()}&${percentEncode(baseUrl)}&${percentEncode(paramString)}`;
  const signingKey = `${percentEncode(consumerSecret)}&`;
  const signature = crypto.createHmac('sha1', signingKey).update(signatureBase).digest('base64');

  const headerParams: Record<string, string> = { ...oauthParams, oauth_signature: signature };
  const headerValue = Object.keys(headerParams)
    .sort()
    .map((k) => `${percentEncode(k)}="${percentEncode(headerParams[k])}"`)
    .join(', ');

  return `OAuth ${headerValue}`;
}

async function enforceRateLimit(maxPerMinute: number) {
  const now = Date.now();
  while (requestTimestamps.length > 0 && now - requestTimestamps[0] > 60_000) {
    requestTimestamps.shift();
  }
  if (requestTimestamps.length >= maxPerMinute) {
    const waitMs = Math.max(100, 60_000 - (now - requestTimestamps[0]) + 50);
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
  requestTimestamps.push(Date.now());
}

function postJsonOnce<T>(
  baseUrl: string,
  path: string,
  body: unknown,
  authHeader?: string,
  timeoutMs = 45_000
): Promise<GeoVictoriaApiResponse<T>> {
  return new Promise((resolve) => {
    const started = Date.now();
    let settled = false;
    const finish = (resp: GeoVictoriaApiResponse<T>) => {
      if (!settled) {
        settled = true;
        resolve(resp);
      }
    };

    try {
      const urlObj = new URL(`${baseUrl}${path}`);
      const payload = JSON.stringify(body ?? {});
      const req = https.request(
        {
          hostname: urlObj.hostname,
          port: urlObj.port ? Number(urlObj.port) : 443,
          path: `${urlObj.pathname}${urlObj.search}`,
          method: 'POST',
          agent: false,
          family: 4,
          timeout: timeoutMs,
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'Content-Length': Buffer.byteLength(payload, 'utf8'),
            Connection: 'close',
            ...(authHeader ? { Authorization: authHeader } : {}),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            const elapsedMs = Date.now() - started;
            const status = res.statusCode ?? 0;
            const rawText = Buffer.concat(chunks).toString('utf8');
            let parsed: T | null = null;
            try {
              parsed = rawText ? (JSON.parse(rawText) as T) : null;
            } catch {
              parsed = null;
            }
            const ok = status >= 200 && status < 300;
            const trimmedBody = rawText.trim();
            finish({
              ok,
              status,
              elapsedMs,
              data: parsed,
              rawPreview: rawText.slice(0, 800),
              error: ok ? undefined : `HTTP ${status}${trimmedBody ? `: ${trimmedBody.slice(0, 300)}` : ''}`,
            });
          });
        }
      );

      req.on('timeout', () => {
        req.destroy(Object.assign(new Error(`Timeout tras ${timeoutMs}ms`), { code: 'ETIMEDOUT' }));
      });

      req.on('error', (err: NodeJS.ErrnoException) => {
        const detail = err.code ? `${err.code}: ${err.message}` : err.message || 'Error de red con GeoVictoria';
        finish({
          ok: false,
          status: 0,
          elapsedMs: Date.now() - started,
          data: null,
          rawPreview: '',
          error: detail,
        });
      });

      req.write(payload);
      req.end();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Error preparando petición HTTPS';
      finish({
        ok: false,
        status: 0,
        elapsedMs: Date.now() - started,
        data: null,
        rawPreview: '',
        error: msg,
      });
    }
  });
}

async function postJson<T>(
  baseUrl: string,
  path: string,
  body: unknown,
  authHeader?: string,
  maxCallsPerMinute = 30,
  onApiCall?: (meta: GeoVictoriaApiCallMeta) => void
): Promise<GeoVictoriaApiResponse<T>> {
  if (!baseUrl.startsWith('https://')) {
    return {
      ok: false,
      status: 0,
      elapsedMs: 0,
      data: null,
      rawPreview: '',
      error: 'Solo se permiten URLs HTTPS para GeoVictoria.',
    };
  }

  const isWriteEndpoint =
    path.includes('/Planning') || path.includes('/TimeOff/Upsert') || path.includes('/TimeOff/Delete');
  const maxRetries = isWriteEndpoint ? 0 : 2;
  const isAuth = path === '/api/v1/Login';

  let lastRes: GeoVictoriaApiResponse<T> | null = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    await enforceRateLimit(maxCallsPerMinute);
    const res = await postJsonOnce<T>(baseUrl, path, body, authHeader, 45_000);
    onApiCall?.({ endpoint: path, isAuth, isRetry: attempt > 0, ok: res.ok, status: res.status });
    lastRes = res;
    const transient = res.status === 0 || res.status === 429 || res.status >= 500;
    if (res.ok || !transient || attempt === maxRetries) {
      return res;
    }
    const backoffMs = 500 * Math.pow(3, attempt);
    await new Promise((resolve) => setTimeout(resolve, backoffMs));
  }

  return lastRes!;
}

export class GeoVictoriaApiClient {
  private readonly creds: GeoVictoriaCredentials;
  private readonly maxCallsPerMinute: number;
  private readonly onApiCall?: (meta: GeoVictoriaApiCallMeta) => void;

  constructor(
    creds?: GeoVictoriaCredentials,
    maxCallsPerMinute = 30,
    onApiCall?: (meta: GeoVictoriaApiCallMeta) => void
  ) {
    const resolved = creds || resolveEnvCredentials();
    if (!resolved) {
      throw new Error('Credenciales de GeoVictoria no configuradas en el servidor (GEOVICTORIA_CONSUMER_KEY / GEOVICTORIA_CONSUMER_SECRET).');
    }
    this.creds = {
      ...resolved,
      apiV3Url: (resolved.apiV3Url || DEFAULT_APIV3_URL).replace(/\/+$/, ''),
      customerApiUrl: (resolved.customerApiUrl || DEFAULT_CUSTOMERAPI_URL).replace(/\/+$/, ''),
    };
    this.maxCallsPerMinute = maxCallsPerMinute;
    this.onApiCall = onApiCall;
  }

  private getKeyHash(): string {
    return crypto.createHash('sha256').update(this.creds.consumerKey).digest('hex').slice(0, 12);
  }

  async getBearerToken(forceRefresh = false): Promise<{ ok: boolean; token?: string; status: number; error?: string }> {
    const keyHash = this.getKeyHash();
    if (!forceRefresh && cachedBearer && cachedBearer.keyHash === keyHash && Date.now() < cachedBearer.expiresAt) {
      return { ok: true, token: cachedBearer.token, status: 200 };
    }

    const res = await postJson<{ token?: string; Token?: string }>(
      this.creds.customerApiUrl!,
      '/api/v1/Login',
      { User: this.creds.consumerKey, Password: this.creds.consumerSecret },
      undefined,
      this.maxCallsPerMinute,
      this.onApiCall
    );

    const token = res.data?.token || res.data?.Token;
    if (!res.ok || !token) {
      return { ok: false, status: res.status, error: res.error || 'Login GeoVictoria sin token' };
    }

    cachedBearer = {
      token,
      expiresAt: Date.now() + TOKEN_TTL_MS,
      keyHash,
    };
    return { ok: true, token, status: res.status };
  }

  async postApiV3<T>(path: string, body: unknown = {}): Promise<GeoVictoriaApiResponse<T>> {
    const authHeader = buildOAuth1Header(
      'POST',
      `${this.creds.apiV3Url}${path}`,
      this.creds.consumerKey,
      this.creds.consumerSecret
    );
    return postJson<T>(this.creds.apiV3Url!, path, body, authHeader, this.maxCallsPerMinute, this.onApiCall);
  }

  async postCustomerApi<T>(path: string, body: unknown = {}): Promise<GeoVictoriaApiResponse<T>> {
    const login = await this.getBearerToken(false);
    if (!login.ok || !login.token) {
      return {
        ok: false,
        status: login.status,
        elapsedMs: 0,
        data: null,
        rawPreview: '',
        error: login.error || 'No se pudo obtener token Bearer',
      };
    }

    let res = await postJson<T>(
      this.creds.customerApiUrl!,
      path,
      body,
      `Bearer ${login.token}`,
      this.maxCallsPerMinute,
      this.onApiCall
    );

    if (res.status === 401) {
      const refreshed = await this.getBearerToken(true);
      if (refreshed.ok && refreshed.token) {
        res = await postJson<T>(
          this.creds.customerApiUrl!,
          path,
          body,
          `Bearer ${refreshed.token}`,
          this.maxCallsPerMinute,
          this.onApiCall
        );
      }
    }

    return res;
  }

  // ---- Métodos oficiales de Solo Lectura ----

  fetchUsersList() {
    return this.postApiV3<GeoVictoriaUser[]>('/api/User/List', {});
  }

  fetchShiftsList() {
    return this.postApiV3<GeoVictoriaShiftItem[]>('/api/Shift/List', {});
  }

  fetchTimeOffTypes() {
    return this.postCustomerApi<GeoVictoriaTimeOffType[]>('/api/v1/TimeOff/GetTypes', {});
  }

  fetchGroupsList() {
    return this.postCustomerApi<Array<{ Description?: string }>>('/api/v1/Group/List', {});
  }

  fetchAttendanceBook(startDate14: string, endDate14: string, userIdentifiers: string[]) {
    return this.postCustomerApi<GeoVictoriaAttendanceBookResponse>('/api/v1/attendancebook', {
      StartDate: startDate14,
      EndDate: endDate14,
      UserIds: userIdentifiers.join(','),
    });
  }

  fetchPunchesByUsersDates(startDate14: string, endDate14: string, userIdentifiers: string[]) {
    return this.postCustomerApi<GeoVictoriaPunchRaw[]>('/api/v1/Punch/ListByUsersDates', {
      StartDate: startDate14,
      EndDate: endDate14,
      UserIds: userIdentifiers.join(','),
    });
  }

  fetchTimeOffGet(startDate14: string, endDate14: string, userIdentifiers: string[]) {
    return this.postCustomerApi<GeoVictoriaTimeOffRaw[]>('/api/v1/TimeOff/Get', {
      StartDate: startDate14,
      EndDate: endDate14,
      UserIds: userIdentifiers.join(','),
    });
  }

  // ---- Métodos oficiales de Escritura (bloqueados salvo habilitación explícita) ----

  private assertWriteAllowed(allowRealWrite: boolean) {
    if (!allowRealWrite || process.env.GEOVICTORIA_ALLOW_WRITES !== 'true') {
      throw new Error(
        'Escritura real hacia GeoVictoria bloqueada por seguridad (requiere sync_writes_enabled=true y GEOVICTORIA_ALLOW_WRITES=true).'
      );
    }
  }

  writePlanning(
    payload: Array<
      | { User: string; Shift: Array<{ ShiftId: string; Date: string }> }
      | { user: string; shift: Array<{ SHIFT_ID: string; DATE: string }> }
    >,
    allowRealWrite = false
  ) {
    this.assertWriteAllowed(allowRealWrite);
    const serialized = payload.map((entry) => ({
      User: String('User' in entry ? entry.User : entry.user),
      Shift: ('Shift' in entry ? entry.Shift : entry.shift).map((s) => ({
        ShiftId: String('ShiftId' in s ? s.ShiftId : s.SHIFT_ID),
        Date: String('Date' in s ? s.Date : s.DATE),
      })),
    }));
    return this.postCustomerApi('/api/v1/Planning', serialized);
  }

  upsertTimeOff(
    payload: {
      UserIdentifier: string;
      TimeOffTypeId: string;
      StartDate: string;
      EndDate: string;
      CreatedByIdentifier: string;
      StartTime?: string;
      EndTime?: string;
    },
    allowRealWrite = false
  ) {
    this.assertWriteAllowed(allowRealWrite);
    return this.postCustomerApi('/api/v1/TimeOff/Upsert', payload);
  }

  deleteTimeOff(
    payload: {
      UserIdentifier: string;
      StartDate: string;
      EndDate: string;
      TimeOffTypeId?: string;
    },
    allowRealWrite = false
  ) {
    this.assertWriteAllowed(allowRealWrite);
    return this.postCustomerApi('/api/v1/TimeOff/Delete', payload);
  }
}
