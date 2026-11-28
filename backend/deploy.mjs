/**
 * 部署 / 初始化脚本（Cloudflare REST API，不依赖 wrangler）
 *
 * 用法：
 *   node deploy.mjs schema      # 建表 + 初始版次（幂等）
 *   node deploy.mjs worker      # 上传 Worker 脚本
 *   node deploy.mjs secrets     # 写入管理员口令 / 签名密钥
 *   node deploy.mjs all         # 以上全部
 *   node deploy.mjs info        # 查看当前部署信息
 *
 * 凭据来源（按优先级）：
 *   环境变量 CLOUDFLARE_API_TOKEN、CLOUDFLARE_ACCOUNT_ID
 *   或 backend/.dev.vars（KEY=VALUE）
 *   D1 数据库 id 会写入 backend/.deploy.json（非机密，已 gitignore）
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const ROOT = new URL('.', import.meta.url);
const CFG_FILE = new URL('.deploy.json', ROOT);
const VAR_FILE = new URL('.dev.vars', ROOT);
const API = 'https://api.cloudflare.com/client/v4';

function loadVars() {
  const out = {};
  if (existsSync(VAR_FILE)) {
    for (const line of readFileSync(VAR_FILE, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (!m) continue;
      out[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
  return out;
}

const vars = loadVars();
const TOKEN = process.env.CLOUDFLARE_API_TOKEN || vars.CLOUDFLARE_API_TOKEN;
const ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID || vars.CLOUDFLARE_ACCOUNT_ID || '';
const WORKER = process.env.WORKER_NAME || 'wenyan-api';
const DB_NAME = process.env.D1_NAME || 'wenyan';

if (!TOKEN) {
  console.error('缺少 CLOUDFLARE_API_TOKEN（环境变量或 backend/.dev.vars）');
  process.exit(1);
}

let cfg = {};
if (existsSync(CFG_FILE)) {
  try { cfg = JSON.parse(readFileSync(CFG_FILE, 'utf8')); } catch (e) { cfg = {}; }
}
if (ACCOUNT) cfg.account_id = ACCOUNT;
cfg.worker = WORKER;
if (!cfg.account_id) {
  console.error('缺少 CLOUDFLARE_ACCOUNT_ID');
  process.exit(1);
}

function saveCfg() {
  writeFileSync(CFG_FILE, JSON.stringify(cfg, null, 2) + '\n');
}

async function api(path, opts = {}) {
  const res = await fetch(API + path, {
    method: opts.method || 'GET',
    headers: {
      Authorization: 'Bearer ' + TOKEN,
      ...(opts.body && !(opts.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
      ...(opts.headers || {})
    },
    body: opts.body && !(opts.body instanceof FormData) ? JSON.stringify(opts.body) : opts.body
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (e) { data = { raw: text }; }
  if (!res.ok || (data && data.success === false)) {
    const msg = data && data.errors && data.errors.map(e => e.message).join('; ');
    throw new Error(`${opts.method || 'GET'} ${path} → ${res.status} ${msg || text.slice(0, 300)}`);
  }
  return data;
}

async function findAccount() {
  if (cfg.account_id) return cfg.account_id;
  const r = await api('/accounts');
  if (!r.result || !r.result.length) throw new Error('这个 token 看不到任何 Cloudflare 账户');
  cfg.account_id = r.result[0].id;
  saveCfg();
  return cfg.account_id;
}

async function ensureD1() {
  const acc = await findAccount();
  if (cfg.d1_id) return cfg.d1_id;
  const list = await api(`/accounts/${acc}/d1/database`);
  const hit = (list.result || []).find(d => d.name === DB_NAME);
  if (hit) {
    cfg.d1_id = hit.uuid;
    saveCfg();
    console.log('使用已有 D1：' + DB_NAME + ' (' + hit.uuid + ')');
    return cfg.d1_id;
  }
  const made = await api(`/accounts/${acc}/d1/database`, { method: 'POST', body: { name: DB_NAME } });
  cfg.d1_id = made.result.uuid;
  saveCfg();
  console.log('已创建 D1：' + DB_NAME + ' (' + made.result.uuid + ')');
  return cfg.d1_id;
}

function schemaStatements() {
  const raw = readFileSync(new URL('schema.sql', ROOT), 'utf8');
  const cleaned = raw
    .split(/\r?\n/)
    .map(line => line.replace(/--.*$/, ''))
    .join('\n');
  return cleaned.split(';').map(s => s.trim()).filter(Boolean);
}

async function applySchema() {
  const acc = await findAccount();
  const db = await ensureD1();
  const stmts = schemaStatements();
  let i = 0;
  for (const sql of stmts) {
    i++;
    try {
      await api(`/accounts/${acc}/d1/database/${db}/query`, { method: 'POST', body: { sql } });
      console.log(`  ${i}/${stmts.length} ok  ${sql.slice(0, 56).replace(/\s+/g, ' ')}`);
    } catch (e) {
      console.error(`  ${i}/${stmts.length} FAIL ${e.message}`);
      throw e;
    }
  }
  const row = await api(`/accounts/${acc}/d1/database/${db}/query`, {
    method: 'POST', body: { sql: "SELECT v FROM settings WHERE k='current_rev'" }
  });
  const rev = row.result && row.result[0] && row.result[0].results && row.result[0].results[0];
  console.log('数据库就绪，当前版次 v' + (rev ? rev.v : '?'));
}

async function uploadWorker() {
  const acc = await findAccount();
  const db = await ensureD1();
  const code = readFileSync(new URL('src/index.js', ROOT), 'utf8');
  const metadata = {
    main_module: 'index.js',
    compatibility_date: '2026-11-01',
    bindings: [
      { type: 'd1', name: 'DB', id: db }
    ]
  };
  const fd = new FormData();
  fd.append('metadata', JSON.stringify(metadata));
  fd.append('index.js', new Blob([code], { type: 'application/javascript+module' }), 'index.js');
  const r = await api(`/accounts/${acc}/workers/scripts/${WORKER}`, { method: 'PUT', body: fd });
  console.log('Worker 已上传：' + WORKER + '（' + (r.result && r.result.modified_on || 'ok') + '）');
  try {
    const sub = await api(`/accounts/${acc}/workers/scripts/${WORKER}/subdomain`, {
      method: 'PUT', body: { enabled: true }
    });
    console.log('workers.dev：' + (sub.result && sub.result.subdomain ? 'https://' + WORKER + '.' + sub.result.subdomain + '.workers.dev' : '已启用'));
  } catch (e) {
    console.log('workers.dev 启用提示：' + e.message);
  }
}

async function putSecrets() {
  const acc = await findAccount();
  const s = {
    ADMIN_PASSWORD: vars.ADMIN_PASSWORD || process.env.ADMIN_PASSWORD,
    SESSION_SECRET: vars.SESSION_SECRET || process.env.SESSION_SECRET,
    IP_SALT: vars.IP_SALT || process.env.IP_SALT
  };
  if (!s.ADMIN_PASSWORD || !s.SESSION_SECRET) {
    throw new Error('缺少 ADMIN_PASSWORD / SESSION_SECRET（写到 backend/.dev.vars）');
  }
  for (const [name, text] of Object.entries(s)) {
    if (!text) continue;
    await api(`/accounts/${acc}/workers/scripts/${WORKER}/secrets`, {
      method: 'PUT', body: { name, text: String(text), type: 'secret_text' }
    });
    console.log('  密钥已写入：' + name);
  }
}

function printInfo() {
  console.log(JSON.stringify({
    account_id: cfg.account_id,
    d1_id: cfg.d1_id,
    worker: WORKER,
    worker_url: cfg.account_id ? `https://${WORKER}.${cfg.account_id}.workers.dev` : '(unknown)',
    pages_url: cfg.pages_url || '(未部署 Pages)'
  }, null, 2));
  console.log('\n注意：workers.dev 在部分网络不可达；前端会同时探测 Pages 镜像。');
}

const cmd = process.argv[2] || 'info';
try {
  if (cmd === 'schema') await applySchema();
  else if (cmd === 'worker') await uploadWorker();
  else if (cmd === 'secrets') await putSecrets();
  else if (cmd === 'all') { await applySchema(); await putSecrets(); await uploadWorker(); printInfo(); }
  else if (cmd === 'info') printInfo();
  else { console.error('未知命令：' + cmd); process.exit(1); }
} catch (e) {
  console.error('部署失败：' + e.message);
  process.exit(1);
}
