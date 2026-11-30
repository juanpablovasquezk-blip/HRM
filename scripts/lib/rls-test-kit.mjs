/**
 * Kit de pruebas con RLS REAL para mÃ³dulos migrados (Fase 1A).
 *  - runAsRole: ejecuta SQL como un rol de PostgreSQL con claims JWT sintÃ©ticos (igual que PostgREST).
 *  - userClient: mini cliente compatible con el subconjunto de supabase-js que usa el cÃ³digo migrado
 *    (from().select/insert/update/delete/upsert + eq/neq/gt/gte/lt/lte/in/is/order/limit/single/maybeSingle y rpc()).
 *    NO soporta relaciones embebidas ("tabla(col)"): una consulta con embebidos lanza error a propÃ³sito, porque en
 *    producciÃ³n esas uniones pasan por RLS de cada tabla y deben migrarse a consultas separadas.
 *  - IDS: identidades sintÃ©ticas del arnÃ©s de integraciÃ³n.
 */
import postgres from 'postgres';

export const IDS = {
  company: '10000000-0000-4000-8000-000000000001', area: '10000000-0000-4000-8000-000000000002',
  posOp: '10000000-0000-4000-8000-000000000003', shiftAm: '10000000-0000-4000-8000-000000000004',
  defTica: '10000000-0000-4000-8000-000000000005', defMed: '10000000-0000-4000-8000-000000000006',
  uAdmin: '20000000-0000-4000-8000-000000000001', uHr: '20000000-0000-4000-8000-000000000002',
  uSup: '20000000-0000-4000-8000-000000000003', uAssistLegacy: '20000000-0000-4000-8000-000000000004',
  uSafety: '20000000-0000-4000-8000-000000000005', uWorkerA: '20000000-0000-4000-8000-000000000006',
  uWorkerBUnlinked: '20000000-0000-4000-8000-000000000007', uWorkerAmbiguous: '20000000-0000-4000-8000-000000000008',
  pWorkerA: '30000000-0000-4000-8000-000000000001', pWorkerB: '30000000-0000-4000-8000-000000000002',
  pDup1: '30000000-0000-4000-8000-000000000003', pDup2: '30000000-0000-4000-8000-000000000004',
};
export const ROLE_USERS = {
  ADMIN: IDS.uAdmin, HR: IDS.uHr, SUPERVISOR: IDS.uSup, AIRPORT_ASSISTANT: IDS.uAssistLegacy,
  SAFETY_OFFICER: IDS.uSafety, USER: IDS.uWorkerA,
};

export function connect(url = process.env.TEST_DATABASE_URL) {
  if (!url) throw new Error('TEST_DATABASE_URL requerida (use scripts/run-local-module-test.ps1)');
  const host = new URL(url).hostname;
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) throw new Error('El kit solo opera sobre PostgreSQL local desechable.');
  return postgres(url, { max: 2, onnotice: () => {} });
}

export async function runAsRole(sql, dbRole, uid, fn) {
  return sql.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL ROLE ${dbRole}`);
    await tx.unsafe(`SELECT set_config('request.jwt.claim.sub', '${uid || ''}', true)`);
    await tx.unsafe(`SELECT set_config('request.jwt.claim.role', '${dbRole}', true)`);
    await tx.unsafe(`SELECT set_config('request.jwt.claims', '${JSON.stringify(uid ? { sub: uid, role: dbRole } : { role: dbRole })}', true)`);
    return fn(tx);
  });
}

const IDENT = /^[a-z_][a-z0-9_]*$/i;
const q = (id) => { if (!IDENT.test(id)) throw new Error(`identificador no vÃ¡lido: ${id}`); return `"${id}"`; };
const FILTER_OPS = { eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' };

class Builder {
  constructor(sql, uid, dbRole, table) {
    Object.assign(this, { sql, uid, dbRole, table, kind: 'select', cols: '*', filters: [], orders: [], lim: null, payload: null, wantRows: false, mode: null, rpc: null, head: false, countMode: null, conflict: null });
  }
  select(cols = '*', opts = {}) {
    if (this.kind !== 'select') { this.wantRows = true; this.retCols = cols; return this; }
    if (/\(/.test(cols)) throw new Error(`relaciones embebidas no soportadas por el kit: select("${cols.slice(0, 60)}â€¦")`);
    this.cols = cols; this.head = !!opts.head; this.countMode = opts.count || null; return this;
  }
  insert(rows) { this.kind = 'insert'; this.payload = Array.isArray(rows) ? rows : [rows]; return this; }
  upsert(rows, opts = {}) { this.kind = 'upsert'; this.payload = Array.isArray(rows) ? rows : [rows]; this.conflict = opts.onConflict || 'id'; return this; }
  update(obj) { this.kind = 'update'; this.payload = obj; return this; }
  delete() { this.kind = 'delete'; return this; }
  order(col, { ascending = true } = {}) { this.orders.push([col, ascending]); return this; }
  limit(n) { this.lim = n; return this; }
  single() { this.mode = 'single'; return this; }
  maybeSingle() { this.mode = 'maybe'; return this; }
  is(col, v) { this.filters.push([col, 'is', v]); return this; }
  in(col, arr) { this.filters.push([col, 'in', arr]); return this; }
  not() { throw new Error('.not() no soportado por el kit'); }
  or() { throw new Error('.or() no soportado por el kit'); }
  then(res, rej) { return this.exec().then(res, rej); }

  async exec() {
    try {
      const params = []; const p = (v) => { params.push(v); return `$${params.length}`; };
      const where = this.filters.map(([c, op, v]) => {
        if (op === 'in') return `${q(c)} = ANY(${p(v)})`;
        if (op === 'is') return v === null ? `${q(c)} IS NULL` : `${q(c)} IS ${v ? 'TRUE' : 'FALSE'}`;
        return `${q(c)} ${FILTER_OPS[op]} ${p(v)}`;
      });
      const W = where.length ? ` WHERE ${where.join(' AND ')}` : '';
      let text; let rowsWanted = true;
      if (this.rpc) {
        params.length = 0;
        const named = Object.keys(this.rpc.args || {}).map((k) => `${q(k)} => ${p(this.rpc.args[k])}`).join(', ');
        text = `SELECT * FROM public.${q(this.rpc.name)}(${named})`;
        const rowsAll = await runAsRole(this.sql, this.dbRole, this.uid, (tx) => tx.unsafe(text, params));
        return this.finish(this.postFilter([...rowsAll]));
      }
      const cols = this.cols === '*' ? '*' : this.cols.split(',').map((c) => q(c.trim())).join(', ');
      const order = this.orders.length ? ` ORDER BY ${this.orders.map(([c, a]) => `${q(c)} ${a ? 'ASC' : 'DESC'}`).join(', ')}` : '';
      const lim = this.lim ? ` LIMIT ${Number(this.lim)}` : '';
      if (this.kind === 'select') text = `SELECT ${cols} FROM public.${q(this.table)}${W}${order}${lim}`;
      else if (this.kind === 'insert' || this.kind === 'upsert') {
        const keys = [...new Set(this.payload.flatMap((r) => Object.keys(r)))];
        const values = this.payload.map((r) => `(${keys.map((k) => p(r[k] === undefined ? null : (typeof r[k] === 'object' && r[k] !== null && !Array.isArray(r[k]) ? JSON.stringify(r[k]) : r[k]))).join(', ')})`).join(', ');
        text = `INSERT INTO public.${q(this.table)} (${keys.map(q).join(', ')}) VALUES ${values}`;
        if (this.kind === 'upsert') text += ` ON CONFLICT (${this.conflict.split(',').map((c) => q(c.trim())).join(', ')}) DO UPDATE SET ${keys.filter((k) => !this.conflict.split(',').map((c) => c.trim()).includes(k)).map((k) => `${q(k)} = EXCLUDED.${q(k)}`).join(', ')}`;
        text += ' RETURNING *';
      } else if (this.kind === 'update') {
        const keys = Object.keys(this.payload);
        text = `UPDATE public.${q(this.table)} SET ${keys.map((k) => `${q(k)} = ${p(this.payload[k])}`).join(', ')}${W} RETURNING *`;
      } else { text = `DELETE FROM public.${q(this.table)}${W} RETURNING *`; }
      const rows = await runAsRole(this.sql, this.dbRole, this.uid, (tx) => tx.unsafe(text, params));
      const count = this.countMode ? rows.length : null;
      return this.finish(this.head ? [] : rows, count, this.kind !== 'select' && !this.wantRows);
    } catch (e) {
      return { data: null, error: { code: e.code || 'ERR', message: e.message }, count: null, status: e.code === '42501' ? 401 : 400 };
    }
  }
  postFilter(rows) {
    let r = rows;
    for (const [c, op, v] of this.filters) {
      r = r.filter((row) => op === 'in' ? v.includes(row[c]) : op === 'is' ? (v === null ? row[c] == null : row[c] === v)
        : op === 'eq' ? row[c] === v : op === 'neq' ? row[c] !== v : op === 'gt' ? row[c] > v : op === 'gte' ? row[c] >= v : op === 'lt' ? row[c] < v : row[c] <= v);
    }
    for (const [c, asc] of [...this.orders].reverse()) r.sort((a, b) => (a[c] > b[c] ? 1 : a[c] < b[c] ? -1 : 0) * (asc ? 1 : -1));
    return this.lim ? r.slice(0, this.lim) : r;
  }
  finish(rows, count = null, noData = false) {
    if (noData) return { data: null, error: null, count, status: 204 };
    if (this.mode === 'single') return rows.length === 1 ? { data: rows[0], error: null, count } : { data: null, error: { code: 'PGRST116', message: `se esperaba 1 fila y hay ${rows.length}` }, count };
    if (this.mode === 'maybe') return rows.length <= 1 ? { data: rows[0] ?? null, error: null, count } : { data: null, error: { code: 'PGRST116', message: 'mÃ¡s de una fila' }, count };
    return { data: rows, error: null, count };
  }
}
for (const op of Object.keys(FILTER_OPS)) Builder.prototype[op] = function (c, v) { this.filters.push([c, op, v]); return this; };

export function userClient(sql, uid, dbRole = 'authenticated') {
  return {
    from: (table) => new Builder(sql, uid, dbRole, table),
    rpc: (name, args = {}) => { const b = new Builder(sql, uid, dbRole, null); b.rpc = { name, args }; return b; },
    auth: { getUser: async () => ({ data: { user: uid ? { id: uid } : null }, error: null }) },
  };
}
