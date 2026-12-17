/* Local Supabase-like test harness.
 *
 * Runs the REAL supabase/schema.sql inside PGlite (WASM PostgreSQL) on top of a
 * minimal auth/storage shim. Every query runs in a transaction under the same
 * role PostgREST would use (anon, authenticated or service_role) with
 * request.jwt.claim.sub set, so row level security, column grants, triggers and
 * SECURITY DEFINER functions behave as they do in Supabase.
 *
 * The client returned by createSupabaseClient() implements the subset of the
 * supabase-js API that api/*.js and public/app.js use, so the actual server
 * handlers can be executed against the database. */
import {PGlite} from '@electric-sql/pglite';
import {readFile} from 'node:fs/promises';

const HERE = new URL('.', import.meta.url);
const parsers = {
  1082: v => v,          // date -> 'yyyy-mm-dd' (PostgREST returns strings)
  1114: v => v,          // timestamp
  1184: v => v,          // timestamptz -> ISO-like string
  20: v => Number(v)     // bigint ids -> number (PostgREST JSON numbers)
};

export async function createTestDatabase({schemaPath}={}) {
  const db = await PGlite.create({parsers});
  await db.exec(await readFile(new URL('supabase-shim.sql', HERE), 'utf8'));
  await db.exec(await readFile(schemaPath || new URL('../../supabase/schema.sql', HERE), 'utf8'));
  return new TestDatabase(db);
}

export class TestDatabase {
  constructor(db) { this.db = db; }
  /* Superuser access for fixtures and assertions (bypasses RLS). */
  async admin(sql, params = []) { return this.db.query(sql, params); }
  async close() { await this.db.close(); }
  /* One statement under a PostgREST-like role. Returns {rows} or throws a
     Postgres-shaped error (code, message, details). */
  async run({role = 'anon', uid = null}, sql, params = []) {
    return this.db.transaction(async tx => {
      await tx.query(`select set_config('request.jwt.claim.sub', $1, true)`, [uid || '']);
      await tx.exec(`set local role ${role}`);
      return tx.query(sql, params);
    });
  }
}

const quote = id => {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(String(id))) throw Error('Unsafe identifier ' + id);
  return `"${id}"`;
};
const columnList = cols => {
  const c = String(cols || '*').trim();
  return c === '*' ? '*' : c.split(',').map(x => quote(x.trim())).join(', ');
};
const pgError = e => ({
  code: e.code || null,
  message: e.message,
  details: e.detail || null,
  hint: e.hint || null
});
const toParam = v => (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date))
  ? JSON.stringify(v) : v;

/* A supabase-js-compatible client bound to one role. */
export function createSupabaseClient(testDb, {role = 'anon', uid = null, authUsers = null} = {}) {
  const ctx = {role, uid};
  const q = (sql, params) => testDb.run(ctx, sql, params);

  class Builder {
    constructor(table, schema = 'public') {
      this.table = table; this.schema = schema; this.op = 'select'; this.cols = '*';
      this.retCols = null; this.filters = []; this.orders = []; this.lim = null;
      this.mode = 'many'; this.payload = null;
    }
    select(cols = '*') { if (this.op === 'select') this.cols = cols; else this.retCols = cols; return this; }
    insert(v) { this.op = 'insert'; this.payload = Array.isArray(v) ? v : [v]; return this; }
    update(v) { this.op = 'update'; this.payload = v; return this; }
    delete() { this.op = 'delete'; return this; }
    eq(c, v) { this.filters.push([c, v === null ? 'is' : '=', v]); return this; }
    gt(c, v) { this.filters.push([c, '>', v]); return this; }
    is(c, v) { this.filters.push([c, 'is', v]); return this; }
    in(c, arr) { this.filters.push([c, 'any', arr]); return this; }
    order(c, {ascending = true} = {}) { this.orders.push(`${quote(c)} ${ascending ? 'asc' : 'desc'}`); return this; }
    limit(n) { this.lim = n; return this; }
    single() { this.mode = 'single'; return this; }
    maybeSingle() { this.mode = 'maybe'; return this; }
    then(resolve, reject) { return this.exec().then(resolve, reject); }
    async exec() {
      const params = [];
      const p = v => { params.push(toParam(v)); return `$${params.length}`; };
      const where = this.filters.map(([c, op, v]) => {
        if (op === 'is') return `${quote(c)} is ${v === null ? 'null' : v}`;
        if (op === 'any') return `${quote(c)} = any(${p(v)})`;
        if (op === '>') return `${quote(c)} > ${p(v)}`;
        return `${quote(c)} = ${p(v)}`;
      });
      const whereSql = where.length ? ` where ${where.join(' and ')}` : '';
      const target = `${quote(this.schema)}.${quote(this.table)}`;
      let sql;
      try {
        if (this.op === 'select') {
          sql = `select ${columnList(this.cols)} from ${target}${whereSql}` +
            (this.orders.length ? ` order by ${this.orders.join(', ')}` : '') +
            (this.lim != null ? ` limit ${Number(this.lim)}` : '');
        } else if (this.op === 'insert') {
          const rows = this.payload;
          const keys = [...new Set(rows.flatMap(r => Object.keys(r)))];
          const values = rows.map(r => `(${keys.map(k => r[k] === undefined ? 'default' : p(r[k])).join(', ')})`);
          sql = `insert into ${target} (${keys.map(quote).join(', ')}) values ${values.join(', ')}`;
        } else if (this.op === 'update') {
          const sets = Object.entries(this.payload).map(([k, v]) => `${quote(k)} = ${p(v)}`);
          sql = `update ${target} set ${sets.join(', ')}${whereSql}`;
        } else {
          sql = `delete from ${target}${whereSql}`;
        }
        if (this.retCols) sql += ` returning ${columnList(this.retCols)}`;
        const r = await q(sql, params);
        let data = this.retCols || this.op === 'select' ? r.rows : null;
        if (this.mode === 'single') {
          if (!data || data.length !== 1) return {data: null, error: {code: 'PGRST116', message: `JSON object requested, multiple (or no) rows returned`, details: `The result contains ${data?.length ?? 0} rows`}};
          data = data[0];
        } else if (this.mode === 'maybe') {
          if (data && data.length > 1) return {data: null, error: {code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned'}};
          data = data ? (data[0] ?? null) : null;
        }
        return {data, error: null, count: r.rows.length};
      } catch (e) {
        return {data: null, error: pgError(e)};
      }
    }
  }

  const storageObjects = (bucket, name) => ({
    sql: `select name, metadata from "storage"."objects" where bucket_id = $1 and name = $2`,
    params: [bucket, name]
  });

  return {
    from: table => new Builder(table, 'public'),
    rpc: async (fn, args = {}) => {
      const keys = Object.keys(args);
      const params = keys.map(k => toParam(args[k]));
      const named = keys.map((k, i) => `${k} => $${i + 1}`).join(', ');
      try {
        const r = await q(`select public.${quote(fn)}(${named}) as result`, params);
        return {data: r.rows[0]?.result ?? null, error: null};
      } catch (e) {
        return {data: null, error: pgError(e)};
      }
    },
    auth: {
      getUser: async token => {
        const id = String(token || '').trim();
        const r = await testDb.admin(`select id, email from auth.users where id = $1`, [id]).catch(() => ({rows: []}));
        if (!r.rows[0]) return {data: {user: null}, error: {message: 'invalid JWT'}};
        return {data: {user: r.rows[0]}, error: null};
      },
      admin: {
        createUser: async ({email, password, email_confirm}) => {
          try {
            const r = await testDb.admin(
              `insert into auth.users(email, encrypted_password) values ($1, $2) returning id, email`,
              [String(email).toLowerCase(), password]);
            return {data: {user: r.rows[0]}, error: null};
          } catch (e) {
            return {data: {user: null}, error: {message: /unique/i.test(e.message) ? 'A user with this email address has already been registered' : e.message}};
          }
        },
        updateUserById: async (id, attrs = {}) => {
          const sets = [], params = [];
          if (attrs.email) { params.push(String(attrs.email).toLowerCase()); sets.push(`email = $${params.length}`); }
          if (attrs.password) { params.push(attrs.password); sets.push(`encrypted_password = $${params.length}`); }
          if ('ban_duration' in attrs) sets.push(attrs.ban_duration === 'none' ? 'banned_until = null' : `banned_until = now() + interval '100 years'`);
          if (!sets.length) return {data: {user: null}, error: null};
          params.push(id);
          try {
            const r = await testDb.admin(`update auth.users set ${sets.join(', ')} where id = $${params.length} returning id, email`, params);
            if (!r.rows.length) return {data: {user: null}, error: {message: 'User not found'}};
            return {data: {user: r.rows[0]}, error: null};
          } catch (e) {
            return {data: {user: null}, error: {message: /unique/i.test(e.message) ? 'A user with this email address has already been registered' : e.message}};
          }
        },
        deleteUser: async id => {
          await testDb.admin(`delete from auth.users where id = $1`, [id]);
          return {data: {}, error: null};
        }
      }
    },
    storage: {
      from: bucket => ({
        upload: async (path, file, opts = {}) => {
          const type = opts.contentType || file.type || '';
          const meta = {mimetype: type, size: file.size, contentLength: file.size};
          try {
            await q(`insert into "storage"."objects"(bucket_id, name, owner, metadata) values ($1,$2,$3,$4)`,
              [bucket, path, ctx.uid, JSON.stringify(meta)]);
            return {data: {path}, error: null};
          } catch (e) {
            return {data: null, error: pgError(e)};
          }
        },
        info: async path => {
          const s = storageObjects(bucket, path);
          const r = await q(s.sql, s.params).catch(e => ({rows: [], err: e}));
          if (!r.rows?.length) return {data: null, error: {message: 'Object not found'}};
          const m = r.rows[0].metadata || {};
          return {data: {name: path, contentType: m.mimetype, size: m.size, metadata: m}, error: null};
        },
        list: async (folder, {search} = {}) => {
          const r = await q(`select name, metadata from "storage"."objects" where bucket_id = $1 and name like $2`,
            [bucket, `${folder}/%`]).catch(e => ({rows: []}));
          return {data: r.rows.map(x => ({name: x.name.split('/').pop(), metadata: x.metadata})), error: null};
        },
        remove: async paths => {
          try {
            await q(`delete from "storage"."objects" where bucket_id = $1 and name = any($2)`, [bucket, paths]);
            return {data: paths, error: null};
          } catch (e) { return {data: null, error: pgError(e)}; }
        },
        createSignedUrl: async (path, expiresIn, opts = {}) => {
          const s = storageObjects(bucket, path);
          const r = await q(s.sql, s.params).catch(() => ({rows: []}));
          if (!r.rows.length) return {data: null, error: {message: 'Object not found'}};
          return {data: {signedUrl: `https://storage.test/${bucket}/${path}?token=test${opts.download ? '&download=' + encodeURIComponent(opts.download) : ''}`}, error: null};
        }
      })
    }
  };
}
