/**
 * GeoVictoria API — Diagnóstico Fase 2 (Solo Lectura)
 *
 * Objetivos:
 *   1. Resolver consulta de planificación y marcaciones (AttendanceBook)
 *   2. Evaluar Punch/ListByUsersDates (sin alterar checkpoints)
 *   3. Consultar permisos existentes vía TimeOff/Get
 *   4. Analizar formato de identificadores (RUT) y códigos externos de turnos
 *
 * Cero escritura, cero PII, cero credenciales en salida.
 */

import crypto from "node:crypto";

const CONSUMER_KEY = process.env.GV_CONSUMER_KEY?.trim();
const CONSUMER_SECRET = process.env.GV_CONSUMER_SECRET?.trim();
const APIV3_URL = (process.env.GV_APIV3_URL || "https://apiv3.geovictoria.com").replace(/\/+$/, "");
const CUSTOMERAPI_URL = (process.env.GV_CUSTOMERAPI_URL || "https://customerapi.geovictoria.com").replace(/\/+$/, "");
const DAYS_BACK = Math.max(1, Math.min(31, Number.parseInt(process.env.GV_DAYS_BACK || "7", 10) || 7));
const MAX_WORKERS = Math.max(1, Math.min(20, Number.parseInt(process.env.GV_MAX_WORKERS || "10", 10) || 10));

if (!CONSUMER_KEY || !CONSUMER_SECRET) {
  console.error("ERROR: Faltan GV_CONSUMER_KEY o GV_CONSUMER_SECRET.");
  process.exit(1);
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
  return (
    "OAuth " +
    Object.keys(headerParams)
      .sort()
      .map((k) => `${percentEncode(k)}="${percentEncode(headerParams[k])}"`)
      .join(", ")
  );
}

async function gvRequest(baseUrl, path, { authHeader, body = {} } = {}) {
  const started = Date.now();
  const res = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      ...(authHeader ? { Authorization: authHeader } : {}),
    },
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
  return { ok: res.ok, status: res.status, elapsedMs, json, rawPreview: rawText.slice(0, 260) };
}

function gvOAuth1Post(path, body = {}) {
  const authHeader = buildOAuth1Header("POST", `${APIV3_URL}${path}`, CONSUMER_KEY, CONSUMER_SECRET);
  return gvRequest(APIV3_URL, path, { authHeader, body });
}

function gvBearerPost(path, body = {}, token) {
  return gvRequest(CUSTOMERAPI_URL, path, { authHeader: `Bearer ${token}`, body });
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

function pickField(obj, candidates) {
  if (!obj || typeof obj !== "object") return undefined;
  for (const key of candidates) {
    if (obj[key] !== undefined && obj[key] !== null && obj[key] !== "") return obj[key];
  }
  return undefined;
}

function extractArray(payload) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== "object") return [];
  for (const key of ["Data", "data", "Result", "result", "Users", "users", "Items", "items"]) {
    if (Array.isArray(payload[key])) return payload[key];
  }
  return [];
}

function describeIdentifierPattern(id) {
  const s = String(id || "").trim();
  const hasHyphen = s.includes("-");
  const hasDot = s.includes(".");
  const endsWithK = /k$/i.test(s);
  return `len=${s.length}, guion=${hasHyphen}, punto=${hasDot}, dvK=${endsWithK}`;
}

function summarizePayloadShape(payload) {
  if (payload === null || payload === undefined) return "null";
  if (Array.isArray(payload)) {
    return `Array(${payload.length})` + (payload.length > 0 && typeof payload[0] === "object" ? ` keys=[${Object.keys(payload[0]).join(", ")}]` : "");
  }
  if (typeof payload === "object") {
    const keys = Object.keys(payload);
    const details = keys.map((k) => {
      const v = payload[k];
      if (Array.isArray(v)) return `${k}:Array(${v.length})`;
      if (v && typeof v === "object") return `${k}:Object`;
      return `${k}:${typeof v}`;
    });
    return `Object{${details.join(", ")}}`;
  }
  return typeof payload;
}

function printSection(title) {
  console.log(`\n${"=".repeat(72)}`);
  console.log(title);
  console.log("=".repeat(72));
}

async function main() {
  // 0. Login Bearer
  const loginResp = await gvRequest(CUSTOMERAPI_URL, "/api/v1/Login", {
    body: { User: CONSUMER_KEY, Password: CONSUMER_SECRET },
  });
  const token = loginResp.ok ? loginResp.json?.token || loginResp.json?.Token || null : null;
  console.log(`Login customerapi: HTTP ${loginResp.status} | Token: ${token ? "OK" : "FAIL"}`);

  // 1. Obtener muestra de identificadores activos y patrón de formato (sin imprimir PII)
  printSection("A. FORMATO DE IDENTIFICADORES (RUT) Y TURNOS EXTERNOS");
  const usersResp = await gvOAuth1Post("/api/User/List", {});
  const users = extractArray(usersResp.json);
  const activeIds = [];
  const patterns = new Set();

  for (const u of users) {
    const enabled = pickField(u, ["Enabled", "ENABLED", "Active", "Estado", "Status"]);
    const isAct = enabled === 1 || enabled === true || String(enabled).toLowerCase() === "activo";
    const id = pickField(u, ["Identifier", "IDENTIFIER", "RUT", "Rut", "UserIdentifier"]);
    if (id) patterns.add(describeIdentifierPattern(id));
    if (isAct && id && activeIds.length < MAX_WORKERS) {
      activeIds.push(String(id).trim());
    }
  }
  console.log(`User/List -> total=${users.length}, activos_muestra=${activeIds.length}`);
  console.log(`Patrones Identifier en GeoVictoria: ${[...patterns].join(" | ")}`);
  if (users.length > 0) {
    const u0 = users[0];
    const idKeys = Object.keys(u0).filter((k) => /id|rut|dni|code|user|mail|enable|status/i.test(k));
    console.log(`Campos clave usuario: ${idKeys.join(", ")}`);
  }

  // Revisar código externo en Shift/List
  const shiftsResp = await gvOAuth1Post("/api/Shift/List", {});
  const shifts = extractArray(shiftsResp.json);
  let withExt = 0;
  const sampleShifts = [];
  for (const s of shifts) {
    const ext = pickField(s, ["EXTERNAL_SHIFT_ID", "ExternalShiftId"]);
    if (ext !== undefined && ext !== "-" && String(ext).trim() !== "") withExt++;
    if (sampleShifts.length < 8) {
      sampleShifts.push({
        id: pickField(s, ["ID_SHIFT", "Id"]),
        desc: pickField(s, ["DESCRIPTION", "Description"]),
        ext: ext ?? null,
      });
    }
  }
  console.log(`Shift/List -> total=${shifts.length}, con EXTERNAL_SHIFT_ID=${withExt}`);
  for (const s of sampleShifts) {
    console.log(`  - ID_SHIFT=${s.id} | EXTERNAL_SHIFT_ID=${s.ext ?? "(vacío)"} | ${s.desc}`);
  }

  const toDate = new Date();
  const fromDate = new Date(toDate.getTime() - DAYS_BACK * 24 * 60 * 60 * 1000);
  fromDate.setHours(0, 0, 0, 0);
  toDate.setHours(23, 59, 59, 0);
  const fromStr = formatGvDate(fromDate);
  const toStr = formatGvDate(toDate);

  // -------------------------------------------------------------------------
  // B. Resolver AttendanceBook (Planificación y Marcaciones)
  // -------------------------------------------------------------------------
  printSection("B. ATTENDANCEBOOK — PRUEBAS DE CONTRATOS OFICIALES");
  console.log(`Ventana: ${fromStr} -> ${toStr} | Trabajadores muestra: ${activeIds.length}`);

  const attTests = [
    {
      label: "apiv3 /api/AttendanceBook/Get (Range, from, to, includeAll=1)",
      fn: () => gvOAuth1Post("/api/AttendanceBook/Get", { Range: activeIds.join(","), from: fromStr, to: toStr, includeAll: 1 }),
    },
    {
      label: "apiv3 /api/AttendanceBook/Get (StartDate, EndDate, UserIds string)",
      fn: () => gvOAuth1Post("/api/AttendanceBook/Get", { StartDate: fromStr, EndDate: toStr, UserIds: activeIds.join(",") }),
    },
    {
      label: "customerapi /api/v1/attendancebook (StartDate, EndDate, UserIds string)",
      fn: () => token ? gvBearerPost("/api/v1/attendancebook", { StartDate: fromStr, EndDate: toStr, UserIds: activeIds.join(",") }, token) : null,
    },
    {
      label: "customerapi /api/v1/attendancebook (StartDate, EndDate, UserIds array)",
      fn: () => token ? gvBearerPost("/api/v1/attendancebook", { StartDate: fromStr, EndDate: toStr, UserIds: activeIds }, token) : null,
    },
    {
      label: "customerapi /api/v1/attendancebook (Range, from, to, includeAll=0)",
      fn: () => token ? gvBearerPost("/api/v1/attendancebook", { Range: activeIds.join(","), from: fromStr, to: toStr, includeAll: 0 }, token) : null,
    },
  ];

  for (const t of attTests) {
    const r = await t.fn();
    if (!r) { console.log(`- ${t.label}: OMITIDO (sin token)`); continue; }
    console.log(`- ${t.label}`);
    console.log(`  HTTP ${r.status} (${r.elapsedMs} ms) | Shape: ${summarizePayloadShape(r.json)}`);
    if (!r.ok) {
      console.log(`  Err: ${r.rawPreview}`);
    } else {
      const usersArr = Array.isArray(r.json?.Users) ? r.json.Users : extractArray(r.json);
      if (usersArr.length > 0 && typeof usersArr[0] === "object") {
        const u0 = usersArr[0];
        console.log(`  Primer usuario keys: ${Object.keys(u0).join(", ")}`);
        const ivs = u0.PlannedInterval || u0.Intervals || u0.Days || [];
        if (Array.isArray(ivs) && ivs.length > 0) {
          console.log(`  Primer intervalo keys: ${Object.keys(ivs[0]).join(", ")}`);
          const shiftsInIv = ivs[0].Shifts || ivs[0].Shift || null;
          const punchesInIv = ivs[0].Punches || ivs[0].Marks || null;
          console.log(`  Intervalos u0=${ivs.length} | Shifts=${summarizePayloadShape(shiftsInIv)} | Punches=${summarizePayloadShape(punchesInIv)}`);
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // C. Evaluar Punch/ListByUsersDates (sin alterar checkpoints)
  // -------------------------------------------------------------------------
  printSection("C. PUNCH/LISTBYUSERSDATES — MARCAS HISTÓRICAS SIN CHECKPOINT");
  const punchTests = [
    {
      label: "apiv3 /api/Punch/ListByUsersDates (StartDate, EndDate, UserIds string)",
      fn: () => gvOAuth1Post("/api/Punch/ListByUsersDates", { StartDate: fromStr, EndDate: toStr, UserIds: activeIds.join(",") }),
    },
    {
      label: "apiv3 /api/Punch/ListByUsersDates (from, to, Range)",
      fn: () => gvOAuth1Post("/api/Punch/ListByUsersDates", { from: fromStr, to: toStr, Range: activeIds.join(",") }),
    },
    {
      label: "customerapi /api/v1/Punch/ListByUsersDates (StartDate, EndDate, UserIds string)",
      fn: () => token ? gvBearerPost("/api/v1/Punch/ListByUsersDates", { StartDate: fromStr, EndDate: toStr, UserIds: activeIds.join(",") }, token) : null,
    },
    {
      label: "customerapi /api/Punch/ListByUsersDates (StartDate, EndDate, UserIds string)",
      fn: () => token ? gvBearerPost("/api/Punch/ListByUsersDates", { StartDate: fromStr, EndDate: toStr, UserIds: activeIds.join(",") }, token) : null,
    },
  ];

  for (const t of punchTests) {
    const r = await t.fn();
    if (!r) { console.log(`- ${t.label}: OMITIDO`); continue; }
    console.log(`- ${t.label}`);
    console.log(`  HTTP ${r.status} (${r.elapsedMs} ms) | Shape: ${summarizePayloadShape(r.json)}`);
    if (!r.ok) console.log(`  Err: ${r.rawPreview}`);
  }

  // -------------------------------------------------------------------------
  // D. Consultar permisos existentes mediante TimeOff/Get
  // -------------------------------------------------------------------------
  printSection("D. TIMEOFF/GET — PERMISOS EXISTENTES (ÚLTIMOS 30 DÍAS + 15 DÍAS)");
  const from30 = new Date(toDate.getTime() - 30 * 24 * 60 * 60 * 1000);
  const to15 = new Date(toDate.getTime() + 15 * 24 * 60 * 60 * 1000);
  from30.setHours(0, 0, 0, 0);
  to15.setHours(23, 59, 59, 0);

  const timeOffTests = [
    {
      label: "customerapi /api/v1/TimeOff/Get (StartDate, EndDate, UserIds string)",
      fn: () => token ? gvBearerPost("/api/v1/TimeOff/Get", { StartDate: formatGvDate(from30), EndDate: formatGvDate(to15), UserIds: activeIds.join(",") }, token) : null,
    },
    {
      label: "customerapi /api/v1/TimeOff/Get (StartDate, EndDate, UserIds array)",
      fn: () => token ? gvBearerPost("/api/v1/TimeOff/Get", { StartDate: formatGvDate(from30), EndDate: formatGvDate(to15), UserIds: activeIds }, token) : null,
    },
    {
      label: "customerapi /api/v1/TimeOff/Get (StartDate, EndDate only)",
      fn: () => token ? gvBearerPost("/api/v1/TimeOff/Get", { StartDate: formatGvDate(from30), EndDate: formatGvDate(to15) }, token) : null,
    },
  ];

  for (const t of timeOffTests) {
    const r = await t.fn();
    if (!r) { console.log(`- ${t.label}: OMITIDO`); continue; }
    console.log(`- ${t.label}`);
    console.log(`  HTTP ${r.status} (${r.elapsedMs} ms) | Shape: ${summarizePayloadShape(r.json)}`);
    if (!r.ok) {
      console.log(`  Err: ${r.rawPreview}`);
    } else {
      const arr = extractArray(r.json);
      if (arr.length > 0 && typeof arr[0] === "object") {
        console.log(`  Campos primer permiso: ${Object.keys(arr[0]).join(", ")}`);
        for (const item of arr.slice(0, 5)) {
          const typeId = pickField(item, ["TimeOffTypeId", "ID_TIPO_PERMISO", "TypeId"]);
          const desc = pickField(item, ["TimeOffTypeDescription", "Description", "TranslatedDescription"]);
          const sd = pickField(item, ["StartDate", "Starts"]);
          const ed = pickField(item, ["EndDate", "Ends"]);
          console.log(`    * tipo=${typeId} (${desc ?? "-"}) | ${sd} -> ${ed}`);
        }
      }
    }
  }
}

main().catch((err) => {
  console.error("Error fatal:", err?.message || err);
  process.exit(1);
});
