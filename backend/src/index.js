/**
 * 文言凿空 · 众包修订 / 审核 API
 * ------------------------------------------------------------------
 * 可部署为：
 *   1) Cloudflare Worker（wrangler deploy）
 *   2) Cloudflare Pages Functions（把本文件放到站点根目录并改名 _worker.js）
 *
 * 绑定：D1 数据库，变量名 DB
 * 密钥：ADMIN_PASSWORD（管理员口令）、SESSION_SECRET（签名密钥）、
 *       IP_SALT（IP 哈希盐，可选，缺省用 SESSION_SECRET）
 *
 * 设计要点
 * - 所有公开内容来自「已发布版次」overlay；审核通过才发布新版本。
 * - 发布是「插入新 revision + 改 current_rev 指针」，旧版本永不覆盖，可回滚。
 * - 任何一步失败（校验、数据库、并发冲突）都不会改动当前版本。
 * - 投稿、驳回都保留归档，可追溯。
 */

const VERSION = '1.0.0';
const API = '/api/v1';
const MAX_BODY = 24 * 1024;
const SESSION_TTL = 7 * 24 * 60 * 60 * 1000;   // 管理员登录 7 天有效

const KINDS = new Set(['edit', 'add_blank', 'add_entry', 'trans']);
const EMPTY = Object.freeze({ edits: {}, inserts: [], trans: {}, trx: {}, entries: [] });

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type,Authorization',
  'Access-Control-Max-Age': '86400'
};

const enc = new TextEncoder();
const dec = new TextDecoder();

class ApiError extends Error {
  constructor(status, code, message, extra) {
    super(message || code);
    this.status = status;
    this.code = code;
    this.extra = extra || null;
  }
}

/* ------------------------------------------------------------------ */
/* 基础工具                                                            */
/* ------------------------------------------------------------------ */

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...CORS,
      ...extra
    }
  });
}

function ok(data = {}, extra = {}) {
  return json({ ok: true, ...data }, 200, extra);
}

function fail(status, code, message) {
  return json({ ok: false, error: { code, message } }, status);
}

function nowIso() {
  return new Date().toISOString();
}

function bytesToB64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64ToBytes(str) {
  const s = String(str).replace(/-/g, '+').replace(/_/g, '/');
  const pad = s + '='.repeat((4 - (s.length % 4)) % 4);
  let raw;
  try { raw = atob(pad); } catch (e) { throw new ApiError(401, 'bad_token', '登录状态无效'); }
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function equalBytes(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

async function sha256Hex(text) {
  const d = await crypto.subtle.digest('SHA-256', enc.encode(String(text)));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}

const _keys = new Map();
async function hmacKey(secret) {
  const id = String(secret || '');
  if (_keys.has(id)) return _keys.get(id);
  const k = await crypto.subtle.importKey(
    'raw', enc.encode(id || 'wenyan-empty-secret'),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']
  );
  if (_keys.size > 8) _keys.clear();
  _keys.set(id, k);
  return k;
}

function randomId(len = 10) {
  const chars = '0123456789abcdefghjkmnpqrstuvwxyz';
  const a = new Uint8Array(len);
  crypto.getRandomValues(a);
  let out = '';
  for (let i = 0; i < len; i++) out += chars[a[i] % chars.length];
  return out;
}

function cleanStr(v, min, max, field) {
  if (typeof v !== 'string') throw new ApiError(400, 'invalid', '「' + field + '」格式不对');
  const s = v.trim();
  const n = [...s].length;
  if (n < min || n > max) throw new ApiError(400, 'invalid', '「' + field + '」长度应为 ' + min + '–' + max + ' 个字');
  return s;
}

function optStr(v, max, field) {
  if (v == null) return '';
  return cleanStr(v, 0, max, field || '内容');
}

function intVal(v, min, max, field) {
  const n = typeof v === 'string' ? Number(v) : v;
  if (!Number.isInteger(n) || n < min || n > max) throw new ApiError(400, 'invalid', '「' + field + '」数值不对');
  return n;
}

function aidOf(v, allowCustom) {
  const aid = cleanStr(v, 1, 24, '篇目');
  if (!/^[A-Za-z0-9_]+$/.test(aid)) throw new ApiError(400, 'invalid', '篇目标识不合法');
  if (!allowCustom && aid === '__custom') throw new ApiError(400, 'invalid', '自建词条请使用「新增实词」投稿');
  return aid;
}

function isObj(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function emptyOverlay() {
  return { edits: {}, inserts: [], trans: {}, trx: {}, entries: [] };
}

function clone(v) {
  return JSON.parse(JSON.stringify(v));
}

function normalizeOverlay(raw) {
  const o = emptyOverlay();
  if (!isObj(raw)) return o;
  if (isObj(raw.edits)) o.edits = raw.edits;
  if (Array.isArray(raw.inserts)) o.inserts = raw.inserts;
  if (isObj(raw.trans)) o.trans = raw.trans;
  if (isObj(raw.trx)) o.trx = raw.trx;
  if (Array.isArray(raw.entries)) o.entries = raw.entries;
  return o;
}

/* ------------------------------------------------------------------ */
/* 鉴权                                                               */
/* ------------------------------------------------------------------ */

async function passwordMatches(env, pw) {
  if (!env.ADMIN_PASSWORD) return false;
  const key = await hmacKey('pw:' + (env.SESSION_SECRET || ''));
  const [a, b] = await Promise.all([
    crypto.subtle.sign('HMAC', key, enc.encode(String(pw))),
    crypto.subtle.sign('HMAC', key, enc.encode(String(env.ADMIN_PASSWORD)))
  ]);
  return equalBytes(new Uint8Array(a), new Uint8Array(b));
}

async function signToken(env, payload) {
  const key = await hmacKey('session:' + (env.SESSION_SECRET || ''));
  const body = bytesToB64(enc.encode(JSON.stringify(payload)));
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(body)));
  return body + '.' + bytesToB64(sig);
}

async function verifyToken(env, token) {
  if (!env.SESSION_SECRET) throw new ApiError(503, 'not_configured', '后台签名密钥未设置');
  const parts = String(token || '').split('.');
  if (parts.length !== 2) throw new ApiError(401, 'bad_token', '登录状态无效，请重新登录');
  const key = await hmacKey('session:' + env.SESSION_SECRET);
  let sig;
  try { sig = b64ToBytes(parts[1]); } catch (e) { throw new ApiError(401, 'bad_token', '登录状态无效，请重新登录'); }
  const good = await crypto.subtle.verify('HMAC', key, sig, enc.encode(parts[0]));
  if (!good) throw new ApiError(401, 'bad_token', '登录状态无效，请重新登录');
  let data;
  try { data = JSON.parse(dec.decode(b64ToBytes(parts[0]))); } catch (e) { throw new ApiError(401, 'bad_token', '登录状态无效'); }
  if (data.sub !== 'admin') throw new ApiError(403, 'forbidden', '没有权限');
  if (!data.exp || data.exp < Date.now()) throw new ApiError(401, 'expired', '登录已过期，请重新登录');
  return data;
}

async function requireAdmin(request, env) {
  const auth = request.headers.get('Authorization') || '';
  const m = auth.match(/^Bearer\s+(.+)$/i);
  if (!m) throw new ApiError(401, 'unauthorized', '请先登录管理员');
  return verifyToken(env, m[1].trim());
}

async function ipHashOf(request, env) {
  const ip = request.headers.get('cf-connecting-ip')
    || (request.headers.get('x-forwarded-for') || '').split(',')[0].trim()
    || '0.0.0.0';
  return (await sha256Hex(ip + '|' + (env.IP_SALT || env.SESSION_SECRET || 'wenyan'))).slice(0, 24);
}

/* ------------------------------------------------------------------ */
/* 频率限制                                                            */
/* ------------------------------------------------------------------ */

async function rateLimit(env, ipHash, scope, limit, windowSec, nowMs = Date.now()) {
  const bucket = Math.floor(nowMs / 1000 / windowSec);
  const k = scope + ':' + windowSec + ':' + bucket + ':' + ipHash;
  const row = await env.DB.prepare('SELECT n FROM rate WHERE k = ?').bind(k).first();
  if (row && Number(row.n) >= limit) {
    throw new ApiError(429, 'rate_limited', '操作太频繁了，请过一会儿再试');
  }
  await env.DB.prepare(
    'INSERT INTO rate (k, n, ts) VALUES (?, 1, ?) ON CONFLICT(k) DO UPDATE SET n = n + 1, ts = excluded.ts'
  ).bind(k, nowMs).run();
}

async function tidyRate(env, nowMs = Date.now()) {
  // 小概率触发，清掉三天前的计数，避免表无限增长
  if (Math.random() > 0.03) return;
  try {
    await env.DB.prepare('DELETE FROM rate WHERE ts < ?').bind(nowMs - 3 * 86400 * 1000).run();
  } catch (e) { /* 不影响主流程 */ }
}

/* ------------------------------------------------------------------ */
/* 数据访问                                                            */
/* ------------------------------------------------------------------ */

async function currentRev(env) {
  const row = await env.DB.prepare("SELECT v FROM settings WHERE k = 'current_rev'").first();
  const n = row ? Number(row.v) : 0;
  if (!Number.isInteger(n) || n < 1) throw new ApiError(500, 'no_revision', '数据库还没有初始版本');
  return n;
}

async function readRevision(env, rev) {
  const row = await env.DB.prepare('SELECT * FROM revisions WHERE rev = ?').bind(rev).first();
  if (!row) return null;
  return {
    rev: Number(row.rev),
    parent: row.parent == null ? null : Number(row.parent),
    payload: normalizeOverlay(JSON.parse(row.payload)),
    summary: row.summary || '',
    author: row.author || '',
    created_at: row.created_at,
    updated_at: row.updated_at || row.created_at || null
  };
}

async function currentState(env) {
  const rev = await currentRev(env);
  const r = await readRevision(env, rev);
  if (!r) throw new ApiError(500, 'no_revision', '当前版次数据缺失');
  return r;
}

async function publishRevision(env, cur, payload, summary, author, extraStmts = []) {
  const rev = cur.rev + 1;
  const now = nowIso();
  const stmts = [
    env.DB.prepare(
      'INSERT INTO revisions (rev, parent, payload, summary, author, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind(rev, cur.rev, JSON.stringify(payload), summary, author, now),
    env.DB.prepare("UPDATE settings SET v = ? WHERE k = 'current_rev'").bind(String(rev)),
    ...extraStmts
  ];
  await env.DB.batch(stmts);
  return { rev, now };
}

async function pendingCount(env) {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM contributions WHERE status = 'pending'").first();
  return row ? Number(row.n) : 0;
}

function publicContribution(row, withPayload) {
  const out = {
    id: row.id,
    kind: row.kind,
    aid: row.aid || '',
    target: row.target || '',
    status: row.status,
    author: row.author || '匿名',
    note: row.note || '',
    created_at: row.created_at,
    reviewed_at: row.reviewed_at || null,
    reject_reason: row.reject_reason || null,
    applied_rev: row.applied_rev == null ? null : Number(row.applied_rev)
  };
  if (withPayload) {
    try { out.payload = JSON.parse(row.payload); } catch (e) { out.payload = null; }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 投稿校验                                                            */
/* ------------------------------------------------------------------ */

function normalizeSubmission(body) {
  if (isObj(body.hp) ? Object.keys(body.hp).length : String(body.hp || '').trim()) {
    throw new ApiError(400, 'spam', '提交未通过校验');
  }
  const kind = String(body.kind || '').trim();
  if (!KINDS.has(kind)) throw new ApiError(400, 'invalid', '未知的投稿类型');
  const author = optStr(body.author, 24) || '匿名';
  const note = optStr(body.note, 500);

  if (kind === 'edit') {
    const aid = aidOf(body.aid, false);
    const insert = body.insert ? cleanStr(body.insert, 3, 40, '凿空编号') : '';
    let key = 'b0';
    if (body.key != null && body.key !== '') {
      key = cleanStr(body.key, 2, 10, '义项编号');
      if (!/^[bp]\d{1,4}$/.test(key)) throw new ApiError(400, 'invalid', '义项编号不合法');
    } else if (!insert) {
      throw new ApiError(400, 'invalid', '缺少义项编号');
    }
    const m = cleanStr(body.m, 1, 200, '释义');
    let w = '句式';
    if (key[0] === 'b') w = cleanStr(body.w, 1, 12, '词');
    let old = null;
    if (isObj(body.old)) {
      old = {
        w: optStr(body.old.w, 12),
        m: optStr(body.old.m, 200)
      };
    }
    const context = optStr(body.context, 400);
    return {
      kind, aid, author, note,
      target: insert ? 'ins:' + insert : key,
      payload: { key, insert, w, m, old, context }
    };
  }

  if (kind === 'add_blank') {
    const aid = aidOf(body.aid, false);
    const pi = intVal(body.pi, 0, 999, '段落');
    const off = intVal(body.off, 0, 200000, '位置');
    const w = cleanStr(body.w, 1, 12, '词');
    const m = cleanStr(body.m, 1, 200, '释义');
    const context = optStr(body.context, 400);
    return { kind, aid, author, note, target: '', payload: { pi, off, w, m, context } };
  }

  if (kind === 'add_entry') {
    const w = cleanStr(body.w, 1, 12, '实词');
    const list = Array.isArray(body.s) ? body.s : [];
    if (!list.length || list.length > 8) throw new ApiError(400, 'invalid', '义项数量应为 1–8 条');
    const s = list.map((it, i) => {
      if (!isObj(it)) throw new ApiError(400, 'invalid', '第 ' + (i + 1) + ' 条义项格式不对');
      const ex = cleanStr(it.ex, 1, 200, '例句');
      const d = cleanStr(it.d, 1, 200, '释义');
      let pos = Number.isInteger(it.pos) ? it.pos : -1;
      if (pos < 0 || pos > ex.length || ex.slice(pos, pos + w.length) !== w) pos = ex.indexOf(w);
      if (pos < 0) throw new ApiError(400, 'invalid', '例句里没有「' + w + '」');
      return { ex, d, pos };
    });
    return { kind, aid: '__custom', author, note, target: '', payload: { w, s } };
  }

  // trans：段落级用 trx，原句级用 trans
  const aid = aidOf(body.aid, false);
  const idx = intVal(body.idx, 0, 999, '序号');
  const mode = body.mode === 'b' ? 'b' : 'p';
  const text = cleanStr(body.text, 1, 2000, '译文');
  return {
    kind, aid, author, note,
    target: (mode === 'p' ? 'p' : 'b') + idx,
    payload: { mode, idx, text }
  };
}

/* 取当前线上值，写进归档，便于审阅 diff */
function overlayValue(overlay, c) {
  try {
    if (c.kind === 'edit') {
      if (String(c.target || '').startsWith('ins:')) {
        const id = c.target.slice(4);
        const it = overlay.inserts.find(x => x.id === id);
        return it ? { w: it.w, m: it.m } : null;
      }
      return overlay.edits[c.aid + ':' + c.target] || null;
    }
    if (c.kind === 'trans') {
      const p = c.payload;
      const key = c.aid + ':' + p.idx;
      const v = p.mode === 'p' ? overlay.trx[key] : overlay.trans[key];
      return v ? { text: v } : null;
    }
  } catch (e) { /* ignore */ }
  return null;
}

/* ------------------------------------------------------------------ */
/* 合并变更（纯函数；冲突时抛 409）                                     */
/* ------------------------------------------------------------------ */

function applyChange(overlay, c, opts = {}) {
  const force = !!opts.force;
  const p = c.payload;

  if (c.kind === 'edit') {
    const target = String(c.target || '');
    if (target.startsWith('ins:')) {
      const id = target.slice(4);
      const it = overlay.inserts.find(x => x.id === id);
      if (!it) throw new ApiError(404, 'not_found', '该凿空已不存在，可能已回滚');
      if (!force && p.old && (it.w !== p.old.w || it.m !== p.old.m)) {
        throw new ApiError(409, 'conflict', '该凿空刚被改过，请刷新后再提交');
      }
      it.w = p.w;
      it.m = p.m;
      return '修订凿空「' + p.w + '」释义（' + c.aid + '）';
    }

    const key = c.aid + ':' + target;
    const cur = overlay.edits[key] || null;
    if (!force && p.old && cur && (cur.w !== p.old.w || cur.m !== p.old.m)) {
      throw new ApiError(409, 'conflict', '该义项刚被改过，请刷新后再提交');
    }
    overlay.edits[key] = target[0] === 'p' ? { m: p.m } : { w: p.w, m: p.m };
    return target[0] === 'p'
      ? '修订句式「' + p.m + '」（' + c.aid + ' ' + target + '）'
      : '修订「' + p.w + '」释义为「' + p.m + '」（' + c.aid + ' ' + target + '）';
  }

  if (c.kind === 'add_blank') {
    const off = p.off;
    const w = p.w;
    const overlap = overlay.inserts.find(x => x.aid === c.aid && x.pi === p.pi
      && !(x.off + String(x.w).length <= off || off + w.length <= x.off));
    if (overlap && !force) {
      throw new ApiError(409, 'conflict', '该位置已经有凿空了，请刷新后再试');
    }
    const id = p.id || ('ins_' + c.id);
    if (!overlay.inserts.some(x => x.id === id)) {
      overlay.inserts.push({
        id, aid: c.aid, pi: p.pi, off, w, m: p.m,
        context: p.context || '', by: c.author || '', at: c.created_at || nowIso()
      });
    }
    return '新增凿空「' + w + '」→「' + p.m + '」（' + c.aid + ' 第 ' + (p.pi + 1) + ' 段）';
  }

  if (c.kind === 'add_entry') {
    const w = p.w;
    const dup = overlay.entries.find(e => e.w === w
      && Array.isArray(e.s) && e.s.some(x => x && x.ex === p.s[0].ex));
    if (dup && !force) throw new ApiError(409, 'conflict', '这条例句已经收录过了');
    const id = p.id || ('ent_' + c.id);
    if (!overlay.entries.some(x => x.id === id)) {
      overlay.entries.push({
        id, w, s: p.s, by: c.author || '', at: c.created_at || nowIso()
      });
    }
    return '新增实词「' + w + '」（' + p.s.length + ' 个义项）';
  }

  if (c.kind === 'trans') {
    const key = c.aid + ':' + p.idx;
    const bag = p.mode === 'p' ? overlay.trx : overlay.trans;
    const cur = bag[key];
    if (!force && p.old && cur && cur !== p.old) {
      throw new ApiError(409, 'conflict', '该段译文刚被改过，请刷新后再提交');
    }
    bag[key] = p.text;
    return '修订译文（' + c.aid + ' 第 ' + (p.idx + 1) + ' 段）';
  }

  throw new ApiError(400, 'invalid', '未知的投稿类型');
}

/* ------------------------------------------------------------------ */
/* 路由                                                               */
/* ------------------------------------------------------------------ */

async function readJson(request) {
  const len = Number(request.headers.get('content-length') || 0);
  if (len > MAX_BODY) throw new ApiError(413, 'too_large', '内容太长了');
  const text = await request.text();
  if (text.length > MAX_BODY) throw new ApiError(413, 'too_large', '内容太长了');
  let body;
  try { body = JSON.parse(text); } catch (e) { throw new ApiError(400, 'bad_json', '提交格式错误'); }
  if (!isObj(body)) throw new ApiError(400, 'bad_json', '提交格式错误');
  return body;
}

async function handleOverlay(env, request) {
  const url = new URL(request.url);
  const cur = await currentState(env);
  let state = cur;
  const revParam = url.searchParams.get('rev');
  if (revParam != null && revParam !== '') {
    const want = intVal(revParam, 1, 999999, '版次');
    const r = await readRevision(env, want);
    if (!r) throw new ApiError(404, 'not_found', '没有这个版次');
    state = r;
  }
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(JSON.stringify(state.payload)));
  const hash = [...new Uint8Array(digest)].slice(0, 6).map(b => b.toString(16).padStart(2, '0')).join('');
  const etag = '"wy-r' + state.rev + '-' + hash + '"';
  if (request.headers.get('If-None-Match') === etag) {
    return new Response(null, { status: 304, headers: { ...CORS, ETag: etag } });
  }
  // 不能让边缘缓存住旧版：投稿/审核后要立刻能读到新版
  const headers = {
    ETag: etag,
    'Cache-Control': 'no-store'
  };
  return ok({
    rev: state.rev,
    current: state.rev === cur.rev,
    updated_at: state.updated_at || state.created_at,
    pending: await pendingCount(env),
    data: state.payload
  }, headers);
}

async function handleSubmit(request, env) {
  const ipHash = await ipHashOf(request, env);
  await rateLimit(env, ipHash, 'submit-min', 8, 60);
  await rateLimit(env, ipHash, 'submit-day', 80, 86400);
  const body = await readJson(request);
  const c = normalizeSubmission(body);
  const cur = await currentState(env);
  const oldValue = overlayValue(cur.payload, c);
  const id = randomId(10);
  const now = nowIso();
  await env.DB.prepare(
    `INSERT INTO contributions
     (id, kind, aid, target, payload, base_rev, old_value, note, author, status, created_at, ip_hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
  ).bind(
    id, c.kind, c.aid, c.target, JSON.stringify(c.payload), cur.rev,
    oldValue ? JSON.stringify(oldValue) : null, c.note, c.author, now, ipHash
  ).run();
  await tidyRate(env);
  return ok({ id, status: 'pending', base_rev: cur.rev, created_at: now });
}

async function handleContribution(env, id) {
  if (!/^[0-9a-z]{6,32}$/.test(id)) throw new ApiError(400, 'invalid', '编号不合法');
  const row = await env.DB.prepare('SELECT * FROM contributions WHERE id = ?').bind(id).first();
  if (!row) throw new ApiError(404, 'not_found', '没有这条投稿');
  return ok({ contribution: publicContribution(row, true) });
}

async function handleLogin(request, env) {
  const ipHash = await ipHashOf(request, env);
  await rateLimit(env, ipHash, 'login', 8, 600);
  if (!env.ADMIN_PASSWORD || !env.SESSION_SECRET) {
    throw new ApiError(503, 'not_configured', '后台还没配置管理员口令');
  }
  const body = await readJson(request);
  const pw = cleanStr(body.password, 1, 200, '口令');
  if (!(await passwordMatches(env, pw))) {
    throw new ApiError(401, 'bad_password', '口令不对');
  }
  const iat = Date.now();
  const exp = iat + SESSION_TTL;
  const token = await signToken(env, { sub: 'admin', iat, exp });
  return ok({ token, exp, ttl: SESSION_TTL });
}

async function handleQueue(env, url) {
  const status = url.searchParams.get('status') || 'pending';
  if (!['pending', 'approved', 'rejected', 'all'].includes(status)) {
    throw new ApiError(400, 'invalid', '状态不合法');
  }
  const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit') || 200)));
  const offset = Math.min(100000, Math.max(0, Number(url.searchParams.get('offset') || 0)));
  const sql = status === 'all'
    ? 'SELECT * FROM contributions ORDER BY created_at DESC LIMIT ? OFFSET ?'
    : 'SELECT * FROM contributions WHERE status = ? ORDER BY created_at DESC LIMIT ? OFFSET ?';
  const stmt = status === 'all'
    ? env.DB.prepare(sql).bind(limit, offset)
    : env.DB.prepare(sql).bind(status, limit, offset);
  const res = await stmt.all();
  const items = (res.results || []).map(r => publicContribution(r, true));
  return ok({ items, status, limit, offset });
}

async function handleApprove(env, id, body) {
  if (!/^[0-9a-z]{6,32}$/.test(id)) throw new ApiError(400, 'invalid', '编号不合法');
  const row = await env.DB.prepare("SELECT * FROM contributions WHERE id = ? AND status = 'pending'").bind(id).first();
  if (!row) throw new ApiError(404, 'not_found', '这条投稿不存在或已处理');
  const cur = await currentState(env);
  const payload = clone(cur.payload);
  const c = {
    id: row.id,
    kind: row.kind,
    aid: row.aid || '',
    target: row.target || '',
    payload: JSON.parse(row.payload),
    author: row.author || '匿名',
    created_at: row.created_at
  };
  const summary = applyChange(payload, c, { force: !!(body && body.force) });
  const now = nowIso();
  const rev = cur.rev + 1;
  try {
    await env.DB.batch([
      env.DB.prepare(
        'INSERT INTO revisions (rev, parent, payload, summary, author, created_at) VALUES (?, ?, ?, ?, ?, ?)'
      ).bind(rev, cur.rev, JSON.stringify(payload), summary, '管理员', now),
      env.DB.prepare("UPDATE settings SET v = ? WHERE k = 'current_rev'").bind(String(rev)),
      env.DB.prepare(
        "UPDATE contributions SET status = 'approved', reviewed_at = ?, reviewed_by = 'admin', applied_rev = ? WHERE id = ? AND status = 'pending'"
      ).bind(now, rev, id)
    ]);
  } catch (e) {
    throw new ApiError(409, 'concurrent', '恰好有人在同时发布，请刷新后重试');
  }
  return ok({ id, status: 'approved', rev, summary });
}

async function handleReject(env, id, body) {
  if (!/^[0-9a-z]{6,32}$/.test(id)) throw new ApiError(400, 'invalid', '编号不合法');
  const reason = optStr(body.reason, 300) || '未说明理由';
  const now = nowIso();
  const res = await env.DB.prepare(
    "UPDATE contributions SET status = 'rejected', reject_reason = ?, reviewed_at = ?, reviewed_by = 'admin' WHERE id = ? AND status = 'pending'"
  ).bind(reason, now, id).run();
  if (!res || !res.meta || !res.meta.changes) {
    throw new ApiError(409, 'not_pending', '这条投稿已经处理过了');
  }
  return ok({ id, status: 'rejected', reviewed_at: now });
}

async function handleBatchApprove(env, body) {
  const force = !!body.force;
  const amend = !!body.amend;
  const all = !!body.all;
  let ids = [];
  if (Array.isArray(body.ids)) {
    ids = [...new Set(body.ids.filter(x => typeof x === 'string' && /^[0-9a-z]{6,32}$/.test(x)))].slice(0, 100);
  }
  if (!all && !ids.length) throw new ApiError(400, 'invalid', '没有选择待审投稿');
  const cur = await currentState(env);
  let rows = [];
  if (all) {
    const r = await env.DB.prepare(
      "SELECT * FROM contributions WHERE status = 'pending' ORDER BY created_at ASC, id ASC LIMIT 500"
    ).all();
    rows = r.results || [];
  } else {
    const ph = ids.map(() => '?').join(',');
    const r = await env.DB.prepare(
      `SELECT * FROM contributions WHERE status = 'pending' AND id IN (${ph}) ORDER BY created_at ASC, id ASC`
    ).bind(...ids).all();
    rows = r.results || [];
  }
  if (!rows.length) return ok({ approved: [], skipped: [], rev: cur.rev, amended: amend });

  const payload = clone(cur.payload);
  const approved = [], skipped = [], labels = [];
  for (const row of rows) {
    let c;
    try {
      c = {
        id: row.id, kind: row.kind, aid: row.aid || '', target: row.target || '',
        payload: JSON.parse(row.payload), author: row.author || '匿名', created_at: row.created_at
      };
    } catch (e) {
      skipped.push({ id: row.id, code: 'bad_payload', message: '投稿内容损坏' });
      continue;
    }
    try {
      const s = applyChange(payload, c, { force });
      approved.push(row.id);
      if (s) labels.push(s);
    } catch (e) {
      if (e instanceof ApiError) skipped.push({ id: row.id, code: e.code, message: e.message });
      else throw e;
    }
  }
  if (!approved.length) return ok({ approved: [], skipped, rev: cur.rev, amended: amend });

  const now = nowIso();
  const baseSummary = '批量通过 ' + approved.length + ' 条：' + labels.slice(0, 3).join('；') + (labels.length > 3 ? '…' : '');
  const summary = amend
    ? ((cur.summary ? cur.summary + '；' : '') + '并入 ' + approved.length + ' 条').slice(0, 300)
    : baseSummary.slice(0, 300);
  const ph2 = approved.map(() => '?').join(',');
  const stmts = [];
  let rev = cur.rev;
  if (amend) {
    stmts.push(
      env.DB.prepare('UPDATE revisions SET payload = ?, summary = ?, updated_at = ? WHERE rev = ?')
        .bind(JSON.stringify(payload), summary, now, cur.rev),
      env.DB.prepare(
        `UPDATE contributions SET status = 'approved', reviewed_at = ?, reviewed_by = 'admin', applied_rev = ? WHERE status = 'pending' AND id IN (${ph2})`
      ).bind(now, cur.rev, ...approved)
    );
  } else {
    rev = cur.rev + 1;
    stmts.push(
      env.DB.prepare('INSERT INTO revisions (rev, parent, payload, summary, author, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .bind(rev, cur.rev, JSON.stringify(payload), summary, '管理员', now, now),
      env.DB.prepare("UPDATE settings SET v = ? WHERE k = 'current_rev'").bind(String(rev)),
      env.DB.prepare(
        `UPDATE contributions SET status = 'approved', reviewed_at = ?, reviewed_by = 'admin', applied_rev = ? WHERE status = 'pending' AND id IN (${ph2})`
      ).bind(now, rev, ...approved)
    );
  }
  try {
    await env.DB.batch(stmts);
  } catch (e) {
    throw new ApiError(409, 'concurrent', '恰好有人在同时发布，请刷新后重试');
  }
  return ok({ approved, skipped, rev, amended: amend, summary });
}

/* 管理员手动改当前版本号；目标版本号已存在时需 force=true 覆盖 */
async function handleRenumber(env, body) {
  const target = intVal(body.rev, 1, 999999, '版本号');
  const force = !!body.force;
  const clearHistory = !!body.clearHistory;
  const cur = await currentState(env);
  if (target === cur.rev) return ok({ rev: target, previous: target, changed: false, cleared: false });
  const all = await env.DB.prepare('SELECT rev FROM revisions').all();
  const revs = (all.results || []).map(r => Number(r.rev));
  const targetExists = revs.includes(target);
  if (targetExists && !force) {
    throw new ApiError(409, 'occupied', 'v' + target + ' 已被占用；确认覆盖请加 force');
  }
  if (!clearHistory && revs.some(r => r !== cur.rev && r > target)) {
    throw new ApiError(409, 'collision', '目标号低于现有历史版本，未来会撞号；确认清空历史请加 clearHistory');
  }
  const stmts = [];
  if (clearHistory) {
    stmts.push(env.DB.prepare('DELETE FROM revisions WHERE rev <> ?').bind(cur.rev));
  } else if (targetExists) {
    stmts.push(env.DB.prepare('DELETE FROM revisions WHERE rev = ?').bind(target));
  }
  stmts.push(
    env.DB.prepare('UPDATE revisions SET rev = ?, parent = NULL WHERE rev = ?').bind(target, cur.rev),
    env.DB.prepare("UPDATE settings SET v = ? WHERE k = 'current_rev'").bind(String(target)),
    clearHistory
      ? env.DB.prepare('UPDATE contributions SET applied_rev = ? WHERE applied_rev IS NOT NULL').bind(target)
      : env.DB.prepare('UPDATE contributions SET applied_rev = ? WHERE applied_rev = ?').bind(target, cur.rev)
  );
  try {
    await env.DB.batch(stmts);
  } catch (e) {
    throw new ApiError(409, 'concurrent', '版本号冲突，请刷新后重试');
  }
  return ok({ rev: target, previous: cur.rev, changed: true, cleared: clearHistory });
}

async function handleRevisions(env, url) {
  const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') || 40)));
  const res = await env.DB.prepare(
    'SELECT rev, parent, summary, author, created_at, updated_at, length(payload) AS size FROM revisions ORDER BY rev DESC LIMIT ?'
  ).bind(limit).all();
  const cur = await currentRev(env);
  return ok({
    current: cur,
    items: (res.results || []).map(r => ({
      rev: Number(r.rev),
      parent: r.parent == null ? null : Number(r.parent),
      summary: r.summary || '',
      author: r.author || '',
      created_at: r.created_at,
      updated_at: r.updated_at || r.created_at,
      size: Number(r.size || 0)
    }))
  });
}

async function handleRollback(env, body) {
  const want = intVal(body.rev, 1, 999999, '版次');
  const cur = await currentState(env);
  if (want === cur.rev) throw new ApiError(400, 'same', '已经是这个版次了');
  const target = await readRevision(env, want);
  if (!target) throw new ApiError(404, 'not_found', '没有这个版次');
  const rev = cur.rev + 1;
  const now = nowIso();
  try {
    await env.DB.batch([
      env.DB.prepare(
        'INSERT INTO revisions (rev, parent, payload, summary, author, created_at) VALUES (?, ?, ?, ?, ?, ?)'
      ).bind(rev, cur.rev, JSON.stringify(target.payload), '回滚到 v' + want, '管理员', now),
      env.DB.prepare("UPDATE settings SET v = ? WHERE k = 'current_rev'").bind(String(rev))
    ]);
  } catch (e) {
    throw new ApiError(409, 'concurrent', '恰好有人在同时发布，请刷新后重试');
  }
  // 把被跳过的每个版次都补记一条？不：版次本身已保留，回滚只新增一条。
  return ok({ rev, restored_from: want });
}

async function handleAdminChange(request, env) {
  const body = await readJson(request);
  const amend = body.amend !== false;   // 管理员的小改动默认并入当前版本，不涨版本号
  const c = normalizeSubmission(body);
  const cur = await currentState(env);
  const payload = clone(cur.payload);
  const cid = randomId(10);
  const summary = applyChange(payload, {
    id: cid,
    kind: c.kind,
    aid: c.aid,
    target: c.target,
    payload: c.payload,
    author: '管理员',
    created_at: nowIso()
  }, { force: true });
  const now = nowIso();
  const id = cid;
  let rev = cur.rev;
  let finalSummary = summary;
  const contributionInsert = env.DB.prepare(
    `INSERT INTO contributions
     (id, kind, aid, target, payload, base_rev, old_value, note, author, status, created_at, reviewed_at, reviewed_by, applied_rev, ip_hash)
     VALUES (?, ?, ?, ?, ?, ?, NULL, ?, '管理员', 'approved', ?, ?, 'admin', ?, NULL)`
  );
  const stmts = [];
  if (amend) {
    finalSummary = ((cur.summary ? cur.summary + '；' : '') + summary).slice(0, 300);
    stmts.push(
      env.DB.prepare('UPDATE revisions SET payload = ?, summary = ?, updated_at = ? WHERE rev = ?')
        .bind(JSON.stringify(payload), finalSummary, now, cur.rev),
      contributionInsert.bind(id, c.kind, c.aid, c.target, JSON.stringify(c.payload), cur.rev, c.note, now, now, cur.rev)
    );
  } else {
    rev = cur.rev + 1;
    stmts.push(
      env.DB.prepare(
        'INSERT INTO revisions (rev, parent, payload, summary, author, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).bind(rev, cur.rev, JSON.stringify(payload), summary, '管理员', now, now),
      env.DB.prepare("UPDATE settings SET v = ? WHERE k = 'current_rev'").bind(String(rev)),
      contributionInsert.bind(id, c.kind, c.aid, c.target, JSON.stringify(c.payload), cur.rev, c.note, now, now, rev)
    );
  }
  try {
    await env.DB.batch(stmts);
  } catch (e) {
    throw new ApiError(409, 'concurrent', '恰好有人在同时发布，请刷新后重试');
  }
  return ok({ id, rev, amended: amend, summary: finalSummary });
}

async function handleAdminStats(env) {
  const rows = await env.DB.prepare(
    'SELECT status, COUNT(*) AS n FROM contributions GROUP BY status'
  ).all();
  const counts = { pending: 0, approved: 0, rejected: 0 };
  (rows.results || []).forEach(r => { counts[r.status] = Number(r.n); });
  return ok({ counts, rev: await currentRev(env) });
}

/* ------------------------------------------------------------------ */
/* 入口                                                               */
/* ------------------------------------------------------------------ */

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    try {
      if (path === '/' || path === API || path === API + '/health') {
        if (request.method !== 'GET') throw new ApiError(405, 'method', '请求方式不对');
        if (!env.DB) throw new ApiError(503, 'no_db', '数据库还没绑定');
        const rev = await currentRev(env);
        return ok({
          service: 'wenyan-api',
          version: VERSION,
          rev,
          time: nowIso(),
          endpoints: [
            'GET ' + API + '/overlay',
            'POST ' + API + '/contributions',
            'GET ' + API + '/contributions/:id',
            'POST ' + API + '/admin/login'
          ]
        });
      }

      if (path === API + '/overlay') {
        if (request.method !== 'GET') throw new ApiError(405, 'method', '请求方式不对');
        return await handleOverlay(env, request);
      }

      if (path === API + '/contributions') {
        if (request.method !== 'POST') throw new ApiError(405, 'method', '请求方式不对');
        return await handleSubmit(request, env);
      }

      let m = path.match(/^\/api\/v1\/contributions\/([0-9a-z]{6,32})$/);
      if (m) {
        if (request.method !== 'GET') throw new ApiError(405, 'method', '请求方式不对');
        return await handleContribution(env, m[1]);
      }

      if (path === API + '/admin/login') {
        if (request.method !== 'POST') throw new ApiError(405, 'method', '请求方式不对');
        return await handleLogin(request, env);
      }

      if (path.startsWith(API + '/admin/')) {
        await requireAdmin(request, env);
        if (path === API + '/admin/queue' && request.method === 'GET') {
          return await handleQueue(env, url);
        }
        if (path === API + '/admin/revisions' && request.method === 'GET') {
          return await handleRevisions(env, url);
        }
        if (path === API + '/admin/stats' && request.method === 'GET') {
          return await handleAdminStats(env);
        }
        if (path === API + '/admin/rollback' && request.method === 'POST') {
          return await handleRollback(env, await readJson(request));
        }
        if (path === API + '/admin/changes' && request.method === 'POST') {
          return await handleAdminChange(request, env);
        }
        if (path === API + '/admin/contributions/approve-batch' && request.method === 'POST') {
          return await handleBatchApprove(env, await readJson(request));
        }
        if (path === API + '/admin/renumber' && request.method === 'POST') {
          return await handleRenumber(env, await readJson(request));
        }
        m = path.match(/^\/api\/v1\/admin\/contributions\/([0-9a-z]{6,32})\/(approve|reject)$/);
        if (m && request.method === 'POST') {
          const body = await readJson(request);
          if (m[2] === 'approve') return await handleApprove(env, m[1], body);
          return await handleReject(env, m[1], body);
        }
        throw new ApiError(404, 'not_found', '没有这个接口');
      }

      throw new ApiError(404, 'not_found', '没有这个接口');
    } catch (e) {
      if (e instanceof ApiError) {
        return fail(e.status, e.code, e.message);
      }
      console.error('wenyan-api error', e && e.stack || e);
      return fail(500, 'internal', '服务器开小差了，请稍后再试');
    }
  }
};
