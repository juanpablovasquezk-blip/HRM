/**
 * GeoVictoria API — Diagnóstico Fase 3 (Solo Lectura: Grupos, Dispositivos, Origen y Geocercas)
 * Cero escritura, cero PII, cero credenciales en salida.
 */
import crypto from "node:crypto";

const CONSUMER_KEY = process.env.GV_CONSUMER_KEY?.trim();
const CONSUMER_SECRET = process.env.GV_CONSUMER_SECRET?.trim();
const APIV3_URL = (process.env.GV_APIV3_URL || "https://apiv3.geovictoria.com").replace(/\/+$/, "");
const CUSTOMERAPI_URL = (process.env.GV_CUSTOMERAPI_URL || "https://customerapi.geovictoria.com").replace(/\/+$/, "");

function percentEncode(v) {
  return encodeURIComponent(String(v)).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}
function buildOAuth1Header(method, fullUrl) {
  const u = new URL(fullUrl);
  const baseUrl = `${u.origin}${u.pathname}`;
  const oauth = {
    oauth_consumer_key: CONSUMER_KEY,
    oauth_nonce: crypto.randomBytes(16).toString("hex"),
    oauth_signature_method: "HMAC-SHA1",
    oauth_timestamp: Math.floor(Date.now() / 1000).toString(),
    oauth_version: "1.0",
  };
  const all = [...u.searchParams.entries(), ...Object.entries(oauth)].map(([k, v]) => [percentEncode(k), percentEncode(v)]);
  all.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1));
  const base = `${method}&${percentEncode(baseUrl)}&${percentEncode(all.map(([k, v]) => `${k}=${v}`).join("&"))}`;
  const sig = crypto.createHmac("sha1", `${percentEncode(CONSUMER_SECRET)}&`).update(base).digest("base64");
  const hdr = { ...oauth, oauth_signature: sig };
  return "OAuth " + Object.keys(hdr).sort().map((k) => `${percentEncode(k)}="${percentEncode(hdr[k])}"`).join(", ");
}
async function gvPost(baseUrl, path, body, authHeader) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json", ...(authHeader ? { Authorization: authHeader } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  return { ok: res.ok, status: res.status, json, preview: text.slice(0, 200) };
}
function formatGvDate(d) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

async function main() {
  const login = await gvPost(CUSTOMERAPI_URL, "/api/v1/Login", { User: CONSUMER_KEY, Password: CONSUMER_SECRET });
  const token = login.json?.token;

  // 1. Obtener todos los identificadores activos en memoria para muestrear orígenes/dispositivos sin PII
  const usersResp = await gvPost(APIV3_URL, "/api/User/List", {}, buildOAuth1Header("POST", `${APIV3_URL}/api/User/List`));
  const users = Array.isArray(usersResp.json) ? usersResp.json : [];
  const activeIds = users.filter((u) => u.Enabled === 1 || u.Enabled === true).map((u) => u.Identifier).filter(Boolean);
  const groupCounts = {};
  for (const u of users) {
    if (u.Enabled === 1 || u.Enabled === true) {
      const g = u.GroupIdentifier || "(sin grupo)";
      groupCounts[g] = (groupCounts[g] || 0) + 1;
    }
  }
  console.log("Grupos en User/List (activos):", JSON.stringify(groupCounts));

  // 2. Probar endpoints de catálogos de grupos/cajas/dispositivos
  for (const ep of ["/api/Group/List", "/api/Box/List", "/api/Device/List"]) {
    const r = await gvPost(APIV3_URL, ep, {}, buildOAuth1Header("POST", `${APIV3_URL}${ep}`));
    console.log(`apiv3 ${ep}: HTTP ${r.status} | type=${Array.isArray(r.json) ? `Array(${r.json.length})` : typeof r.json} | keys=${Array.isArray(r.json) && r.json[0] ? Object.keys(r.json[0]).join(",") : r.preview}`);
  }
  if (token) {
    for (const ep of ["/api/v1/Group/List", "/api/v1/Group/Get", "/api/v1/Box/List"]) {
      const r = await gvPost(CUSTOMERAPI_URL, ep, {}, `Bearer ${token}`);
      const keys = Array.isArray(r.json) && r.json[0] ? Object.keys(r.json[0]).join(",") : "";
      const sample = Array.isArray(r.json) ? r.json.map((g) => ({ desc: g.Description || g.DESCRIPTION || g.Name, hasCoords: Boolean(g.Latitude || g.Longitude || g.Radius || g.Geofence) })) : [];
      console.log(`customerapi ${ep}: HTTP ${r.status} | type=${Array.isArray(r.json) ? `Array(${r.json.length})` : typeof r.json} | keys=${keys}`);
      if (sample.length > 0) console.log("  groups:", JSON.stringify(sample));
    }
  }

  // 3. Muestrear 7 días de Punch/ListByUsersDates de todos los activos para inspeccionar valores únicos de Origin, Type, ShiftPunchType, BoxSn, GroupDescription (SIN PII)
  const to = new Date();
  const from = new Date(to.getTime() - 7 * 24 * 60 * 60 * 1000);
  from.setHours(0, 0, 0, 0);
  to.setHours(23, 59, 59, 0);

  const origins = {};
  const types = {};
  const shiftPunchTypes = {};
  const groups = {};
  const boxPresence = { withBoxSn: 0, withoutBoxSn: 0 };
  const sampleBoxSn = new Set();
  let totalPunches = 0;

  for (let i = 0; i < activeIds.length; i += 15) {
    const batch = activeIds.slice(i, i + 15);
    const pr = await gvPost(
      CUSTOMERAPI_URL,
      "/api/v1/Punch/ListByUsersDates",
      { StartDate: formatGvDate(from), EndDate: formatGvDate(to), UserIds: batch.join(",") },
      `Bearer ${token}`
    );
    const list = Array.isArray(pr.json) ? pr.json : [];
    for (const p of list) {
      totalPunches++;
      origins[p.Origin ?? "null"] = (origins[p.Origin ?? "null"] || 0) + 1;
      types[p.Type ?? "null"] = (types[p.Type ?? "null"] || 0) + 1;
      shiftPunchTypes[p.ShiftPunchType ?? "null"] = (shiftPunchTypes[p.ShiftPunchType ?? "null"] || 0) + 1;
      groups[p.GroupDescription ?? "null"] = (groups[p.GroupDescription ?? "null"] || 0) + 1;
      if (p.BoxSn && String(p.BoxSn).trim() !== "") {
        boxPresence.withBoxSn++;
        sampleBoxSn.add(String(p.BoxSn).trim());
      } else {
        boxPresence.withoutBoxSn++;
      }
    }
  }

  console.log(`\nMuestra 7 días Punch/ListByUsersDates (total=${totalPunches} marcas):`);
  console.log("  Origin          :", JSON.stringify(origins));
  console.log("  Type            :", JSON.stringify(types));
  console.log("  ShiftPunchType  :", JSON.stringify(shiftPunchTypes));
  console.log("  GroupDescription:", JSON.stringify(groups));
  console.log("  BoxSn presencia :", JSON.stringify(boxPresence), "distinct BoxSn:", [...sampleBoxSn]);
}

main().catch((e) => { console.error(e); process.exit(1); });
