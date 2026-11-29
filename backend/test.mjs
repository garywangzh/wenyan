/**
 * 本地测试：用 node:sqlite 模拟 D1，直接跑 Worker 的 fetch 入口。
 * 不需要网络、不需要 wrangler。运行：node test.mjs
 */
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker from './src/index.js';

const schema = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');

class Stmt {
  constructor(db, sql, params = []) { this.db = db; this.sql = sql; this.params = params; }
  bind(...p) { return new Stmt(this.db, this.sql, p); }
  first() {
    const row = this.db.prepare(this.sql).get(...this.params);
    return row == null ? null : { ...row };
  }
  all() {
    const rows = this.db.prepare(this.sql).all(...this.params);
    return { success: true, results: rows.map(r => ({ ...r })) };
  }
  run() {
    const r = this.db.prepare(this.sql).run(...this.params);
    return { success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
  }
}

class FakeD1 {
  constructor() { this.db = new DatabaseSync(':memory:'); this.db.exec(schema); }
  prepare(sql) { return new Stmt(this.db, sql); }
  async batch(stmts) {
    this.db.exec('BEGIN');
    try {
      const out = stmts.map(s => s.run());
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
}

const env = {
  DB: new FakeD1(),
  ADMIN_PASSWORD: 'test-admin-pass',
  SESSION_SECRET: 'test-session-secret-0123456789abcdef',
  IP_SALT: 'test-ip-salt'
};

let passed = 0;
let failed = 0;
function ok(cond, name, extra) {
  if (cond) { passed++; console.log('  ✓ ' + name); }
  else { failed++; console.log('  ✗ ' + name + (extra ? '  → ' + JSON.stringify(extra) : '')); }
}

let ipSeq = 0;
async function call(path, opts = {}, ip) {
  const headers = { ...(opts.headers || {}) };
  if (!headers['cf-connecting-ip']) headers['cf-connecting-ip'] = ip || ('10.0.0.' + (++ipSeq % 250));
  const req = new Request('https://api.local' + path, { ...opts, headers });
  const res = await worker.fetch(req, env);
  let body = null;
  try { body = await res.json(); } catch (e) { body = null; }
  return { status: res.status, body, headers: res.headers };
}

function post(path, obj, headers = {}, ip) {
  return call(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(obj)
  }, ip);
}

const auth = tok => ({ Authorization: 'Bearer ' + tok });
const sleep = ms => new Promise(r => setTimeout(r, ms));

console.log('— 基础 —');
{
  const r = await call('/api/v1/health');
  ok(r.status === 200 && r.body.ok && r.body.rev === 1, 'health / 初始 rev=1', r.body);
  const o = await call('/api/v1/overlay');
  ok(o.status === 200 && o.body.data && Array.isArray(o.body.data.inserts), 'overlay 结构完整', o.body);
  const etag = o.headers.get('ETag');
  const o2 = await call('/api/v1/overlay', { headers: { 'If-None-Match': etag } });
  ok(o2.status === 304, 'overlay ETag 命中返回 304', { status: o2.status, etag });
}

console.log('— 管理员登录 —');
let token = '';
{
  const r1 = await post('/api/v1/admin/login', { password: 'wrong' });
  ok(r1.status === 401, '错误口令拒绝', r1.body);
  const r2 = await post('/api/v1/admin/login', { password: 'test-admin-pass' });
  ok(r2.status === 200 && r2.body.token, '正确口令签发 token', r2.body && r2.body.error);
  token = r2.body.token;
  const r3 = await call('/api/v1/admin/queue', { headers: auth('bad.token') });
  ok(r3.status === 401, '伪造 token 被拒', r3.body);
}

console.log('— 投稿 → 审核 → 发布 —');
{
  const r = await post('/api/v1/contributions', {
    kind: 'edit', aid: 'a0', key: 'b3', w: '于', m: '介词，表比较',
    old: { w: '于', m: '比' }, author: '同学甲', note: '教材释义可更准确'
  });
  ok(r.status === 200 && /^[0-9a-z]{10}$/.test(r.body.id), '提交义项修订', r.body);
  const cid = r.body.id;

  const q = await call('/api/v1/admin/queue', { headers: auth(token) });
  ok(q.status === 200 && q.body.items.some(x => x.id === cid), '待审队列出现投稿', q.body && q.body.items.length);

  const ap = await post('/api/v1/admin/contributions/' + cid + '/approve', {}, auth(token));
  ok(ap.status === 200 && ap.body.rev === 2, '通过审核发布 v2', ap.body);

  const o = await call('/api/v1/overlay');
  ok(o.body.rev === 2 && o.body.data.edits['a0:b3'].m === '介词，表比较', '线上 overlay 含新释义', o.body.data.edits);

  const again = await post('/api/v1/admin/contributions/' + cid + '/approve', {}, auth(token));
  ok(again.status === 404, '重复通过被拒（已处理）', again.body);

  const pub = await call('/api/v1/contributions/' + cid);
  ok(pub.status === 200 && pub.body.contribution.status === 'approved', '投稿状态可公开查询', pub.body.contribution && pub.body.contribution.status);
}

console.log('— 新增凿空 —');
let insertId = '';
{
  const r = await post('/api/v1/contributions', {
    kind: 'add_blank', aid: 'a0', pi: 0, off: 4, w: '学', m: '学习', context: '君子曰：学不可以已。'
  });
  ok(r.status === 200, '提交新增凿空', r.body);
  const ap = await post('/api/v1/admin/contributions/' + r.body.id + '/approve', {}, auth(token));
  ok(ap.status === 200 && ap.body.rev === 3, '通过新增凿空', ap.body);
  const o = await call('/api/v1/overlay');
  const ins = o.body.data.inserts[0];
  ok(ins && ins.w === '学' && ins.m === '学习' && ins.pi === 0 && ins.off === 4, 'overlay 含新增凿空', o.body.data.inserts);
  insertId = ins && ins.id;

  // 同一位置再来一条
  const dup = await post('/api/v1/contributions', {
    kind: 'add_blank', aid: 'a0', pi: 0, off: 4, w: '学', m: '仿效'
  });
  const ap2 = await post('/api/v1/admin/contributions/' + dup.body.id + '/approve', {}, auth(token));
  ok(ap2.status === 409, '同位置重复凿空冲突（409）', ap2.body);

  // 修订凿空释义（按稳定 id）
  const ed = await post('/api/v1/admin/changes', {
    kind: 'edit', aid: 'a0', key: 'b0', insert: insertId,
    w: '学', m: '学习（动词）', old: { w: '学', m: '学习' }
  }, auth(token));
  ok(ed.status === 200, '按 id 修订凿空释义', ed.body);
  const o2 = await call('/api/v1/overlay');
  ok(o2.body.data.inserts[0].m === '学习（动词）', '凿空释义已更新', o2.body.data.inserts[0]);
}

console.log('— 驳回与归档 —');
{
  const r = await post('/api/v1/contributions', {
    kind: 'edit', aid: 'a1', key: 'b0', w: '学者', m: '求学的人', note: '测试驳回'
  });
  const revBefore = (await call('/api/v1/overlay')).body.rev;
  const rj = await post('/api/v1/admin/contributions/' + r.body.id + '/reject', { reason: '释义与教材不符' }, auth(token));
  ok(rj.status === 200, '驳回投稿', rj.body);
  const o = await call('/api/v1/overlay');
  ok(o.body.rev === revBefore, '驳回不改动当前版本', { before: revBefore, after: o.body.rev });
  const pub = await call('/api/v1/contributions/' + r.body.id);
  ok(pub.body.contribution.status === 'rejected' && pub.body.contribution.reject_reason === '释义与教材不符', '驳回理由归档', pub.body.contribution);
  const q = await call('/api/v1/admin/queue?status=rejected', { headers: auth(token) });
  ok(q.body.items.some(x => x.id === r.body.id), '驳回记录可查', q.body.items.length);
}

console.log('— 冲突检测 —');
{
  const a = await post('/api/v1/contributions', {
    kind: 'edit', aid: 'a2', key: 'b0', w: '壬戌', m: '壬戌年', old: { w: '壬戌', m: '壬戌年' }
  });
  // 管理员先改
  const ch = await post('/api/v1/admin/changes', {
    kind: 'edit', aid: 'a2', key: 'b0', w: '壬戌', m: '壬戌年（1082）'
  }, auth(token));
  ok(ch.status === 200, '管理员直接发布', ch.body);
  const ap = await post('/api/v1/admin/contributions/' + a.body.id + '/approve', {}, auth(token));
  ok(ap.status === 409, '基线已变 → 冲突 409', ap.body);
  const ap2 = await post('/api/v1/admin/contributions/' + a.body.id + '/approve', { force: true }, auth(token));
  ok(ap2.status === 200, 'force 可强制通过', ap2.body);
}

console.log('— 新增实词（自建词条） —');
{
  const r = await post('/api/v1/contributions', {
    kind: 'add_entry', w: '恨', s: [{ ex: '恨晨光之熹微', d: '遗憾', pos: 0 }]
  });
  ok(r.status === 200, '提交新增实词', r.body);
  const ap = await post('/api/v1/admin/contributions/' + r.body.id + '/approve', {}, auth(token));
  ok(ap.status === 200, '通过新增实词', ap.body);
  const o = await call('/api/v1/overlay');
  ok(o.body.data.entries.length === 1 && o.body.data.entries[0].w === '恨', 'overlay 含新增实词', o.body.data.entries);
}

console.log('— 版次与回滚 —');
{
  const vs = await call('/api/v1/admin/revisions', { headers: auth(token) });
  ok(vs.status === 200 && vs.body.items.length >= 4, '版次列表', vs.body && vs.body.items && vs.body.items.length);
  const cur = vs.body.current;
  const rb = await post('/api/v1/admin/rollback', { rev: 1 }, auth(token));
  ok(rb.status === 200 && rb.body.rev === cur + 1, '回滚生成新版本', rb.body);
  const o = await call('/api/v1/overlay');
  ok(o.body.rev === cur + 1 && Object.keys(o.body.data.edits).length === 0 && o.body.data.inserts.length === 0, '回滚后内容为空', o.body.data);
  const old = await call('/api/v1/overlay?rev=' + cur);
  ok(old.status === 200 && old.body.data.inserts.length > 0, '历史版次仍可访问（存档）', { rev: cur, inserts: old.body.data.inserts.length });
}

console.log('— 输入校验与限流 —');
{
  const bad1 = await post('/api/v1/contributions', { kind: 'nope' });
  ok(bad1.status === 400, '未知类型 400', bad1.body);
  const bad2 = await post('/api/v1/contributions', { kind: 'add_blank', aid: 'a0', pi: 0, off: 1, w: '学', m: '' });
  ok(bad2.status === 400, '空释义 400', bad2.body);
  const bad3 = await post('/api/v1/contributions', { kind: 'add_entry', w: '恨', s: [{ ex: '无此词', d: 'x' }] });
  ok(bad3.status === 400, '例句不含词 400', bad3.body);
  const spam = await post('/api/v1/contributions', { kind: 'edit', aid: 'a0', key: 'b0', w: '君', m: 'x', hp: 'bot' });
  ok(spam.status === 400, '蜜罐拦截', spam.body);
  let got429 = false;
  for (let i = 0; i < 12; i++) {
    const r = await post('/api/v1/contributions', {
      kind: 'edit', aid: 'a0', key: 'b0', w: '君', m: '君子 ' + i
    }, {}, '203.0.113.9');
    if (r.status === 429) { got429 = true; break; }
  }
  ok(got429, '1 分钟限流触发 429');
}

console.log('— 批量通过 / 并入当前版 / 改版本号 —');
{
  const before = await call('/api/v1/overlay');
  const cur = before.body.rev;
  const a = await post('/api/v1/contributions', { kind: 'edit', aid: 'a4', key: 'b0', w: '壬', m: '批量A' });
  const b = await post('/api/v1/contributions', { kind: 'edit', aid: 'a4', key: 'b1', w: '戌', m: '批量B' });
  const batch = await post('/api/v1/admin/contributions/approve-batch', { ids: [a.body.id, b.body.id] }, auth(token));
  ok(batch.status === 200 && batch.body.approved.length === 2 && batch.body.rev === cur + 1, '两条一次通过，只生成一个新版本', batch.body);
  const o1 = await call('/api/v1/overlay');
  ok(o1.body.rev === cur + 1 && o1.body.data.edits['a4:b0'] && o1.body.data.edits['a4:b1'], '批量内容都在同一版里', o1.body.data.edits);

  const c = await post('/api/v1/contributions', { kind: 'edit', aid: 'a4', key: 'b2', w: '壬', m: '并入C' });
  const amend = await post('/api/v1/admin/contributions/approve-batch', { ids: [c.body.id], amend: true }, auth(token));
  ok(amend.status === 200 && amend.body.amended === true && amend.body.rev === cur + 1, '并入当前版本不增加版本号', amend.body);
  const o2 = await call('/api/v1/overlay');
  ok(o2.body.rev === cur + 1 && o2.body.data.edits['a4:b2'] && o2.body.data.edits['a4:b2'].m === '并入C', '当前版内容已更新', o2.body.data.edits['a4:b2']);

  const rn = await post('/api/v1/admin/renumber', { rev: 1, force: true, clearHistory: true }, auth(token));
  ok(rn.status === 200 && rn.body.rev === 1 && rn.body.previous === cur + 1, '当前版本改号为 v1', rn.body);
  const o3 = await call('/api/v1/overlay');
  ok(o3.body.rev === 1 && o3.body.data.edits['a4:b0'] && o3.body.data.edits['a4:b2'], 'v1 保留了当前内容', o3.body.data.edits);
  const vs = await call('/api/v1/admin/revisions', { headers: auth(token) });
  ok(vs.body.current === 1 && vs.body.items.length === 1, '清空历史后只剩 v1', vs.body);

  const d = await post('/api/v1/contributions', { kind: 'edit', aid: 'a4', key: 'b3', w: '壬', m: 'v2test' });
  const next = await post('/api/v1/admin/contributions/approve-batch', { ids: [d.body.id] }, auth(token));
  ok(next.status === 200 && next.body.rev === 2, 'v1 之后的下一版是 v2', next.body);
}

console.log('— 管理员直接发布默认并入当前版 —');
{
  const o0 = await call('/api/v1/overlay');
  const rev0 = o0.body.rev;
  const ch = await post('/api/v1/admin/changes', { kind: 'edit', aid: 'a4', key: 'b4', w: '壬', m: '默认并入' }, auth(token));
  ok(ch.status === 200 && ch.body.amended === true && ch.body.rev === rev0, '默认并入当前版，不涨版本号', ch.body);
  const o1 = await call('/api/v1/overlay');
  ok(o1.body.rev === rev0 && o1.body.data.edits['a4:b4'] && o1.body.data.edits['a4:b4'].m === '默认并入', '内容已写进当前版', o1.body.data.edits['a4:b4']);

  const ch2 = await post('/api/v1/admin/changes', { kind: 'edit', aid: 'a4', key: 'b5', w: '壬', m: '显式新版本', amend: false }, auth(token));
  ok(ch2.status === 200 && ch2.body.amended === false && ch2.body.rev === rev0 + 1, 'amend:false 才新建版本', ch2.body);
}

console.log('— CORS —');
{
  const r = await call('/api/v1/overlay', { method: 'OPTIONS' });
  ok(r.status === 204 && r.headers.get('Access-Control-Allow-Origin') === '*', '预检 204 + CORS', { status: r.status });
}

console.log('');
console.log('通过 ' + passed + ' 项，失败 ' + failed + ' 项');
if (failed) process.exit(1);
