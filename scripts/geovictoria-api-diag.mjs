/**
 * GeoVictoria API — Diagnóstico de Conexión (Solo Lectura)
 *
 * Soporta ambos mecanismos oficiales de autenticación con las mismas credenciales:
 *   - apiv3 (https://apiv3.geovictoria.com)       -> OAuth 1.0 (HMAC-SHA1)
 *   - customerapi (https://customerapi.geovictoria.com) -> Token Bearer vía POST /api/v1/Login
 *
 * Exclusivamente operaciones de lectura (aparte de /api/v1/Login).
 * No expone credenciales, tokens ni PII innecesaria.
 */

import crypto from "node:crypto";

const CONSUMER_KEY = process.env.GV_CONSUMER_KEY?.trim();
const CONSUMER_SECRET = process.env.GV_CONSUMER_SECRET?.trim();
const APIV3_URL = (process.env.GV_APIV3_URL || "https://apiv3.geovictoria.com").replace(/\/+$/, "");
const CUSTOMERAPI_URL = (process.env.GV_CUSTOMERAPI_URL || "https://customerapi.geovictoria.com").replace(/\/+$/, "");
const DAYS_BACK = Math.max(1, Math.min(31, Number.parseInt(process.env.GV_DAYS_BACK || "7", 10) || 7));
const MAX_WORKERS = Math.max(1, Math.min(20, Number.parseInt(process.env.GV_MAX_WORKERS || "5", 10) || 5));

if (!CONSUMER_KEY || !CONSUMER_SECRET) {
  console.error("ERROR: Faltan GV_CONSUMER_KEY o GV_CONSUMER_SECRET. Ejecuta vía scripts/geovictoria-api-diag.ps1.");
  process.exit(1);
}

for (const u of [APIV3_URL, CUSTOMERAPI_URL]) {
  if (!u.startsWith("https://")) {
    console.error(`ERROR: Solo se permite HTTPS (${u}).`);
    process.exit(1);
  }
}

function percentEncode(value) {
  return encodeURIComponent(String(value)).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

function buildOAuth1Header(method, fullUrl, consumerKey, consumerSecret) {
  const urlObj = new URL(fullUrl);
  const baseUrl = `${urlObj.origin}${urlObj.pathname}`;

  const oauthParams = {
    oauth_consumer_key: consumerKey,
    oauth_nonce: crypto.randomBytes(16).toString("hex"),
    oauth_signature_method: "HMAC-SHA1",
    oauth_timestamp: Math.floor(Date.now() / 1000).toString(),
    oauth_version: "1.0",
  };

  const allParams = [];
  for (const [k, v] of urlObj.searchParams.entries()) {
    allParams.push([percentEncode(k), percentEncode(v)]);
  }
  for (const [k, v] of Object.entries(oauthParams)) {
    allParams.push([percentEncode(k), percentEncode(v)]);
  }

  allParams.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1));

  const paramString = allParams.map(([k, v]) => `${k}=${v}`).join("&");
  const signatureBase = `${method.toUpperCase()}&${percentEncode(baseUrl)}&${percentEncode(paramString)}`;
  const signingKey = `${percentEncode(consumerSecret)}&`;
  const signature = crypto.createHmac("sha1", signingKey).update(signatureBase).digest("base64");

  const headerParams = { ...oauthParams, oauth_signature: signature };
  const headerValue = Object.keys(headerParams)
    .sort()
    .map((k) => `${percentEncode(k)}="${percentEncode(headerParams[k])}"`)
    .join(", ");

  return `OAuth ${headerValue}`;
}

async function gvRequest(baseUrl, path, { authHeader, body = {} } = {}) {
  const url = `${baseUrl}${path}`;
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (authHeader) headers.Authorization = authHeader;

  const started = Date.now();
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });

  const elapsedMs = Date.now() - started;
  const rawText = await res.text();
  let json = null;
  try {
    json = rawText ? JSON.parse(rawText) : null;
  } catch {
    json = null;
  }

  return { ok: res.ok, status: res.status, elapsedMs, json, rawPreview: rawText.slice(0, 300) };
}

function gvOAuth1Post(path, body = {}) {
  const fullUrl = `${APIV3_URL}${path}`;
  const authHeader = buildOAuth1Header("POST", fullUrl, CONSUMER_KEY, CONSUMER_SECRET);
  return gvRequest(APIV3_URL, path, { authHeader, body });
}

function gvBearerPost(path, body = {}, token) {
  return gvRequest(CUSTOMERAPI_URL, path, { authHeader: `Bearer ${token}`, body });
}

function extractArray(payload) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== "object") return [];
  for (const key of ["Data", "data", "Result", "result", "Users", "users", "Shifts", "shifts", "Items", "items"]) {
    if (Array.isArray(payload[key])) return payload[key];
  }
  return [];
}

function pickField(obj, candidates) {
  if (!obj || typeof obj !== "object") return undefined;
  for (const key of candidates) {
    if (obj[key] !== undefined && obj[key] !== null && obj[key] !== "") return obj[key];
  }
  return undefined;
}

function isUserActive(u) {
  const raw = pickField(u, ["Enabled", "ENABLED", "enabled", "Active", "ACTIVE", "active", "Estado", "ESTADO", "Status"]);
  if (raw === undefined) return null;
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "number") return raw === 1;
  const norm = String(raw).trim().toLowerCase();
  if (["1", "true", "activo", "active", "enabled", "si", "sí"].includes(norm)) return true;
  if (["0", "false", "inactivo", "inactive", "disabled", "no"].includes(norm)) return false;
  return null;
}

function formatGvDate(date) {
  const pad = (n) => String(n).padStart(2, "0");
  return (
    date.getFullYear().toString() +
    pad(date.getMonth() + 1) +
    pad(date.getDate()) +
    pad(date.getHours()) +
    pad(date.getMinutes()) +
    pad(date.getSeconds())
  );
}

function printSection(title) {
  console.log(`\n${"=".repeat(72)}`);
  console.log(title);
  console.log("=".repeat(72));
}

async function main() {
  console.log("GeoVictoria API Diagnóstico (Solo Lectura)");
  console.log(`apiv3       : ${APIV3_URL} (OAuth 1.0 HMAC-SHA1)`);
  console.log(`customerapi : ${CUSTOMERAPI_URL} (Bearer vía /api/v1/Login)`);
  console.log(`Ventana     : últimos ${DAYS_BACK} días (máx. ${MAX_WORKERS} trabajadores de muestra)`);

  // -------------------------------------------------------------------------
  // 0. Autenticación Token (customerapi POST /api/v1/Login)
  // -------------------------------------------------------------------------
  printSection("0. AUTENTICACIÓN TOKEN — customerapi POST /api/v1/Login");
  const loginResp = await gvRequest(CUSTOMERAPI_URL, "/api/v1/Login", {
    body: { User: CONSUMER_KEY, Password: CONSUMER_SECRET },
  });
  const bearerToken = loginResp.ok ? loginResp.json?.token || loginResp.json?.Token || null : null;
  console.log(`HTTP ${loginResp.status} (${loginResp.elapsedMs} ms) | Token obtenido: ${bearerToken ? "SÍ (oculto)" : "NO"}`);
  if (!loginResp.ok) {
    console.log(`Detalle: ${loginResp.rawPreview}`);
  }

  // -------------------------------------------------------------------------
  // 1. Trabajadores activos (apiv3 OAuth 1.0 -> fallback customerapi Bearer)
  // -------------------------------------------------------------------------
  printSection("1. TRABAJADORES ACTIVOS — POST /api/User/List");
  let usersAuth = "apiv3 (OAuth 1.0)";
  let usersResp = await gvOAuth1Post("/api/User/List", {});
  if (!usersResp.ok && bearerToken) {
    console.log(`apiv3 -> HTTP ${usersResp.status}, probando customerapi (Bearer)...`);
    usersAuth = "customerapi (Bearer)";
    usersResp = await gvBearerPost("/api/User/List", {}, bearerToken);
  }
  console.log(`Fuente: ${usersAuth} -> HTTP ${usersResp.status} (${usersResp.elapsedMs} ms)`);

  const activeIdentifiers = [];
  if (!usersResp.ok) {
    console.log(`Error: ${usersResp.rawPreview}`);
  } else {
    const users = extractArray(usersResp.json);
    let activeCount = 0;
    let inactiveCount = 0;
    let unknownCount = 0;

    for (const u of users) {
      const status = isUserActive(u);
      const id = pickField(u, ["Identifier", "IDENTIFIER", "identifier", "RUT", "Rut", "rut", "UserIdentifier"]);
      if (status === true) {
        activeCount++;
        if (id && activeIdentifiers.length < MAX_WORKERS) activeIdentifiers.push(String(id).trim());
      } else if (status === false) {
        inactiveCount++;
      } else {
        unknownCount++;
        if (id && activeIdentifiers.length < MAX_WORKERS) activeIdentifiers.push(String(id).trim());
      }
    }

    console.log(`Total registros : ${users.length}`);
    console.log(`Activos         : ${activeCount}`);
    console.log(`Inactivos       : ${inactiveCount}`);
    if (unknownCount > 0) console.log(`Estado no det.  : ${unknownCount}`);
    if (users.length > 0) console.log(`Campos esquema  : ${Object.keys(users[0]).join(", ")}`);
    console.log(`(PII omitida; ${activeIdentifiers.length} identificadores muestreados en memoria)`);
  }

  // -------------------------------------------------------------------------
  // 2. Catálogo de turnos (apiv3 OAuth 1.0 -> fallback customerapi Bearer)
  // -------------------------------------------------------------------------
  printSection("2. CATÁLOGO DE TURNOS — POST /api/Shift/List");
  let shiftsAuth = "apiv3 (OAuth 1.0)";
  let shiftsResp = await gvOAuth1Post("/api/Shift/List", {});
  if (!shiftsResp.ok && bearerToken) {
    console.log(`apiv3 -> HTTP ${shiftsResp.status}, probando customerapi (Bearer)...`);
    shiftsAuth = "customerapi (Bearer)";
    shiftsResp = await gvBearerPost("/api/Shift/List", {}, bearerToken);
  }
  console.log(`Fuente: ${shiftsAuth} -> HTTP ${shiftsResp.status} (${shiftsResp.elapsedMs} ms)`);

  if (!shiftsResp.ok) {
    console.log(`Error: ${shiftsResp.rawPreview}`);
  } else {
    const shifts = extractArray(shiftsResp.json);
    console.log(`Total turnos configurados: ${shifts.length}`);
    for (const s of shifts) {
      const id = pickField(s, ["ID_SHIFT", "IdShift", "Id", "id"]) ?? "-";
      const desc = pickField(s, ["DESCRIPTION", "Description", "description", "Name"]) ?? "-";
      const type = pickField(s, ["TYPE_SHIFT", "TypeShift", "Type"]) ?? "-";
      const start = pickField(s, ["START_HOUR", "StartHour"]) ?? "-";
      const end = pickField(s, ["END_HOUR", "EndHour"]) ?? "-";
      const brk = pickField(s, ["BREAK_MINUTES", "BreakMinutes"]) ?? "-";
      const ext = pickField(s, ["EXTERNAL_SHIFT_ID", "ExternalShiftId"]) ?? "-";
      console.log(`  - [${id}] ${desc} | tipo=${type} | ${start}-${end} | colación=${brk}m | ext=${ext}`);
    }
  }

  // -------------------------------------------------------------------------
  // 3. Catálogo de permisos (customerapi TimeOff/GetTypes -> fallback apiv3 Permit/List)
  // -------------------------------------------------------------------------
  printSection("3. CATÁLOGO DE PERMISOS — TimeOff/GetTypes / Permit/List");
  let permitSource = "";
  let permitResp = null;

  if (bearerToken) {
    permitSource = "customerapi (Bearer) /api/v1/TimeOff/GetTypes";
    permitResp = await gvBearerPost("/api/v1/TimeOff/GetTypes", {}, bearerToken);
  }
  if (!permitResp || !permitResp.ok) {
    if (permitResp) console.log(`${permitSource} -> HTTP ${permitResp.status}, probando apiv3 (OAuth 1.0) /api/Permit/List...`);
    permitSource = "apiv3 (OAuth 1.0) /api/Permit/List";
    permitResp = await gvOAuth1Post("/api/Permit/List", {});
  }

  console.log(`Fuente: ${permitSource} -> HTTP ${permitResp.status} (${permitResp.elapsedMs} ms)`);
  if (!permitResp.ok) {
    console.log(`Error: ${permitResp.rawPreview}`);
  } else {
    const items = extractArray(permitResp.json);
    const seen = new Map();
    for (const item of items) {
      const id = pickField(item, ["Id", "id", "ID_TIPO_PERMISO", "TimeOffTypeId", "hashedId"]) ?? "N/A";
      const desc = pickField(item, ["TranslatedDescription", "Description", "DESCRIPCION_TIPO_PERMISO", "Name"]) ?? "Sin descripción";
      const payable = pickField(item, ["IsPayable", "CON_GOCE_SUELDO"]);
      const key = `${id}::${desc}`;
      if (!seen.has(key)) seen.set(key, { id, desc, payable });
    }
    console.log(`Tipos de permiso únicos: ${seen.size}`);
    for (const p of seen.values()) {
      const payLabel = p.payable !== undefined ? ` | goce_sueldo=${p.payable}` : "";
      console.log(`  - [${p.id}] ${p.desc}${payLabel}`);
    }
  }

  // -------------------------------------------------------------------------
  // 4 & 5. Planificación existente y Marcaciones (período acotado, solo lectura)
  // -------------------------------------------------------------------------
  printSection("4 & 5. PLANIFICACIÓN Y MARCACIONES — AttendanceBook");
  console.log("Nota: Planning solo expone escritura (SetSchedule); se consulta AttendanceBook (solo lectura).");
  console.log("Nota: No se llama a Punch/ListPending para no alterar checkpoints del servidor.");

  if (activeIdentifiers.length === 0) {
    console.log("Omitido: sin identificadores activos de User/List.");
    return;
  }

  const toDate = new Date();
  const fromDate = new Date(toDate.getTime() - DAYS_BACK * 24 * 60 * 60 * 1000);
  fromDate.setHours(0, 0, 0, 0);
  toDate.setHours(23, 59, 59, 0);

  const payload = {
    Range: activeIdentifiers.join(","),
    from: formatGvDate(fromDate),
    to: formatGvDate(toDate),
    includeAll: 0,
  };
  console.log(`Rango consultado: ${payload.from} -> ${payload.to} (${activeIdentifiers.length} trabajadores)`);

  let attSource = "apiv3 (OAuth 1.0) /api/AttendanceBook/Get";
  let attResp = await gvOAuth1Post("/api/AttendanceBook/Get", payload);
  if (!attResp.ok) {
    console.log(`${attSource} -> HTTP ${attResp.status}, probando /api/AttendanceBook/GetAttendance...`);
    attSource = "apiv3 (OAuth 1.0) /api/AttendanceBook/GetAttendance";
    attResp = await gvOAuth1Post("/api/AttendanceBook/GetAttendance", payload);
  }
  if (!attResp.ok && bearerToken) {
    console.log(`${attSource} -> HTTP ${attResp.status}, probando customerapi (Bearer) /api/v1/attendancebook...`);
    attSource = "customerapi (Bearer) /api/v1/attendancebook";
    attResp = await gvBearerPost("/api/v1/attendancebook", payload, bearerToken);
  }

  console.log(`Fuente: ${attSource} -> HTTP ${attResp.status} (${attResp.elapsedMs} ms)`);
  if (!attResp.ok) {
    console.log(`Error: ${attResp.rawPreview}`);
  } else {
    const records = extractArray(attResp.json);
    const userRows = records.length > 0 ? records : (attResp.json?.Users || attResp.json?.users || []);
    console.log(`Trabajadores en respuesta: ${Array.isArray(userRows) ? userRows.length : 0}`);

    let intervalCount = 0;
    let plannedShiftCount = 0;
    let punchCount = 0;
    const sampleEvents = [];

    if (Array.isArray(userRows)) {
      for (const row of userRows) {
        const intervals = row?.PlannedInterval || row?.Intervals || row?.intervals || row?.Days || [];
        if (Array.isArray(intervals)) {
          for (const iv of intervals) {
            intervalCount++;
            const shiftId = pickField(iv, ["ShiftId", "ID_SHIFT", "Shift", "Turno"]);
            const punches = iv?.Punches || iv?.punches || iv?.Marks || [];
            if (shiftId) plannedShiftCount++;
            if (Array.isArray(punches)) punchCount += punches.length;
            if (sampleEvents.length < 5) {
              sampleEvents.push({
                date: pickField(iv, ["Date", "Fecha", "StartDate"]) ?? "-",
                hasShift: Boolean(shiftId),
                punches: Array.isArray(punches) ? punches.length : 0,
              });
            }
          }
        }
        const directPunches = row?.Punches || row?.punches || [];
        if (Array.isArray(directPunches)) punchCount += directPunches.length;
      }
    }

    if (attResp.json && typeof attResp.json === "object" && !Array.isArray(attResp.json)) {
      console.log(`Claves raíz respuesta   : ${Object.keys(attResp.json).join(", ")}`);
    }
    console.log(`Intervalos/días leídos  : ${intervalCount}`);
    console.log(`Con turno planificado   : ${plannedShiftCount}`);
    console.log(`Marcaciones detectadas  : ${punchCount}`);
    if (sampleEvents.length > 0) {
      console.log("Muestra anonimizada de intervalos:");
      for (const ev of sampleEvents) {
        console.log(`  - fecha=${ev.date} | turno_planificado=${ev.hasShift} | marcaciones=${ev.punches}`);
      }
    }
  }
}

main().catch((err) => {
  console.error("Error fatal en diagnóstico:", err?.message || err);
  process.exit(1);
});
