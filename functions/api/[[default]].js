/* 可乐菲出入库系统 - EdgeOne Pages 边缘函数版
 *
 * 架构：EdgeOne Pages Functions (V8) + KV 存储
 * 部署：WorkBuddy EdgeOne Makers / edgeone CLI
 *
 * 数据：整个数据库存为一个 KV key（"klf_db"），JSON 序列化
 * 安全：PBKDF2-SHA256 (100k 迭代) 密码哈希，Bearer Token 会话
 *
 * 注意：需要在 EdgeOne Pages 项目里绑定一个 KV 命名空间，
 *       绑定变量名 KLFEI_KV（或任意名，本代码会自动探测常见名）。
 *
 * Author: WorkBuddy for 可乐菲
 */

/* =========================================================
 * KV 兼容层：自动探测绑定的 KV 变量名
 * ========================================================= */
function getKV(env) {
  // 优先：项目绑定的全局变量（EdgeOne Pages 官方方式）
  try {
    if (typeof KLFEI_KV !== 'undefined' && KLFEI_KV) return { kv: KLFEI_KV, name: 'KLFEI_KV' };
  } catch (e) { /* not defined */ }
  // 其次：env 里找
  const tryNames = ['KLFEI_KV', 'klfei_kv', 'KV', 'kv', 'kv_db', 'KV_DB', 'db_kv', 'DB_KV', 'KLEF_KV', 'klf_kv', 'KLF_KV'];
  if (env) {
    for (const n of tryNames) {
      if (env[n] && typeof env[n].get === 'function') return { kv: env[n], name: n };
    }
    // 兜底：扫 env 里任何带 get/put 方法的值
    for (const k of Object.keys(env)) {
      const v = env[k];
      if (v && typeof v === 'object' && typeof v.get === 'function' && typeof v.put === 'function') {
        return { kv: v, name: k };
      }
    }
  }
  // 再扫全局
  try {
    for (const n of tryNames) {
      const v = globalThis[n];
      if (v && typeof v.get === 'function' && typeof v.put === 'function') return { kv: v, name: n };
    }
  } catch (e) { /* ignore */ }
  return { kv: null, name: null };
}

const DB_KEY = 'klf_db';

/* =========================================================
 * Supabase 存储适配层（KV 审批未通过时的替代方案）
 * 需要在 EdgeOne Pages 项目设置→环境变量 中添加：
 *   SUPABASE_URL  = https://xxxx.supabase.co
 *   SUPABASE_KEY  = service_role 密钥（Secret 类型）
 * 可选：SUPABASE_BUCKET = 存储桶名（默认 klf）
 * 接口与 KV 兼容：get(key) -> string|null，put(key, string)
 * ========================================================= */
function makeSupabaseStore(env) {
  const baseUrl = String(env.SUPABASE_URL || '').replace(/\/+$/, '');
  const key = env.SUPABASE_KEY || env.SUPABASE_SERVICE_KEY || '';
  if (!baseUrl || !key || !/^https?:\/\//.test(baseUrl)) return null;
  const bucket = env.SUPABASE_BUCKET || 'klf';
  // 注意：读必须走 /object/authenticated/ 前缀（绕开 CDN 缓存，否则会读到旧数据）
  //       写必须走普通 /object/ 路径（authenticated 路径不支持上传，会报 Bucket not found）
  const readUrl = (k) => baseUrl + '/storage/v1/object/authenticated/' + bucket + '/' + k + '.json';
  const writeUrl = (k) => baseUrl + '/storage/v1/object/' + bucket + '/' + k + '.json';
  const headers = { apikey: key, Authorization: 'Bearer ' + key };
  return {
    kind: 'supabase',
    async get(k) {
      let r;
      // 加 cache-buster 避免 CDN 缓存
      const url = readUrl(k) + '?t=' + Date.now() + Math.random().toString(36).slice(2, 8);
      try {
        r = await fetch(url, { headers: Object.assign({}, headers, { 'Cache-Control': 'no-cache' }) });
      } catch (e) {
        throw new Error('无法连接 Supabase（' + e.message + '），请检查 SUPABASE_URL');
      }
      if (r.status === 404) return null;
      // Supabase 对不存在的对象有时返回 400 + "Object not found" / "NoSuchKey"
      if (r.status === 400) {
        const t = await r.text();
        if (/not found|NoSuchKey|不存在/i.test(t)) return null;
        throw new Error('Supabase 读取失败 400: ' + t.slice(0, 150));
      }
      if (!r.ok) throw new Error('Supabase 读取失败 ' + r.status);
      return await r.text();
    },
    async put(k, v) {
      let r;
      try {
        r = await fetch(writeUrl(k) + '?upsert=true', {
          method: 'POST',
          headers: Object.assign({}, headers, {
            'Content-Type': 'application/json',
            'x-upsert': 'true',
          }),
          body: v,
        });
      } catch (e) {
        throw new Error('无法连接 Supabase（' + e.message + '），请检查 SUPABASE_URL');
      }
      if (!r.ok) {
        const t = await r.text();
        throw new Error('Supabase 写入失败 ' + r.status + ': ' + t.slice(0, 150));
      }
      return true;
    },
  };
}

function emptyDb() {
  return {
    users: [],      // {id, name, pass, salt, role, createdAt}
    items: [],      // {id, code, name, spec, category, unit, qty, minQty, createdAt}
    logs: [],       // {id, time, type, itemId, itemName, spec, unit, before, qty, after, person, remark}
    requests: [],   // {id, type, itemId, itemName, spec, unit, currentQty, qty, reason, applicantId, applicant, time, status, approver, approveTime, note, doneTime, doneQty, doneItemId}
    stocktakes: [], // {id, time, admin, adminId, rows:[{itemId, itemName, spec, unit, bookQty, actualQty, diff}]}
    cats: ['纸张区', '颜料区', '笔具区', '辅助工具区', '手工耗材区', '防护收纳区', '宣传区'], // 分类区域（管理员可增删改）
    sessions: {},   // token -> {userId, createdAt, lastSeen}
  };
}

async function loadDb(kv) {
  const raw = await kv.get(DB_KEY);
  if (!raw) return emptyDb();
  try {
    const d = JSON.parse(raw);
    const base = emptyDb();
    return {
      users: Array.isArray(d.users) ? d.users : [],
      items: Array.isArray(d.items) ? d.items : [],
      logs: Array.isArray(d.logs) ? d.logs : [],
      requests: Array.isArray(d.requests) ? d.requests : [],
      stocktakes: Array.isArray(d.stocktakes) ? d.stocktakes : [],
      cats: (Array.isArray(d.cats) && d.cats.length) ? d.cats.map(c => String(c).trim()).filter(Boolean) : base.cats,
      sessions: (d.sessions && typeof d.sessions === 'object') ? d.sessions : {},
    };
  } catch (e) {
    return emptyDb();
  }
}

async function saveDb(kv, db) {
  // 日志上限保护（防 KV value 超限）：保留最近 2000 条
  if (db.logs.length > 2000) db.logs = db.logs.slice(-2000);
  await kv.put(DB_KEY, JSON.stringify(db));
}

/* 分类兜底：任何被写入物品的分类都必须存在于分类列表，避免物品掉进「其他」或因下拉缺项被清空 */
function ensureCat(db, cat) {
  const c = String(cat || '').trim();
  if (!c) return '';
  db.cats = Array.isArray(db.cats) ? db.cats : [];
  if (!db.cats.includes(c)) db.cats.push(c);
  return c;
}
/* 物品编号：取现有最大编号 +1，避免删除物品后编号重复 */
function nextCode(db) {
  let max = 0;
  for (const it of db.items) {
    const m = /^WL(\d+)$/.exec(String(it.code || ''));
    if (m) max = Math.max(max, parseInt(m[1], 10));
  }
  return 'WL' + String(max + 1).padStart(3, '0');
}

/* =========================================================
 * 工具函数
 * ========================================================= */
function bytesToHex(bytes) {
  return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
}
function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}
function randHex(n) {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return bytesToHex(b);
}
function uid() { return Date.now().toString(36) + randHex(6); }
function pad(n) { return String(n).padStart(2, '0'); }
function today() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function nowStr() {
  const d = new Date(Date.now() + 8 * 3600 * 1000); // 东八区
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

/* PBKDF2-SHA256 密码哈希（Web Crypto 原生实现，不占 JS CPU 时间） */
async function hashPassword(password, saltHex) {
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    'raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: hexToBytes(saltHex), iterations: 100000 },
    keyMaterial, 256
  );
  return bytesToHex(new Uint8Array(bits));
}
async function makePasswordRecord(password) {
  const salt = randHex(16);
  const hash = await hashPassword(password, salt);
  return { salt, hash };
}
async function verifyPassword(password, salt, expectedHash) {
  try {
    const computed = await hashPassword(password, salt);
    return computed === expectedHash;
  } catch (e) { return false; }
}
function newToken() { return randHex(24); }
function isAdmin(u) { return u && u.role === 'admin'; }
function canIn(u) { return u && (u.role === 'admin' || u.role === 'authorized'); }

// 重复提交检测：同一人本次提交内重复、已有相同待审批申请、或当天流水已有相同记录
function findDupMsg(db, user, type, rows) {
  const T = { in: '入库', out: '出库', damage: '报损' }[type] || type;
  const seen = new Set();
  for (const r of rows) {
    const k = (r.itemId || r.name || '') + '|' + r.qty;
    if (seen.has(k)) return `本次提交里「${r.name} × ${r.qty}」出现了多次，请确认是否写错`;
    seen.add(k);
  }
  // 1 分钟内同一物品刚操作过（任意操作人）：提醒防手抖重复录入
  const nowMs = Date.now();
  const parseT = s => new Date(String(s || '').replace(/-/g, '/')).getTime();
  for (const r of rows) {
    const pid = r.itemId || '';
    const recent = (db.logs || []).find(l => l.type === type && (l.itemId || '') === pid
      && Number(l.qty) === Number(r.qty) && parseT(l.time) > 0 && nowMs - parseT(l.time) >= 0 && nowMs - parseT(l.time) < 60000);
    if (recent) return `「${recent.itemName} × ${r.qty}」刚在 1 分钟内由 ${recent.person} ${T}过（${recent.time}），请确认不是重复录入`;
  }
  const todayStr = today();
  for (const r of rows) {
    const pid = r.itemId || '';
    const dupReq = (db.requests || []).find(x => x.status === 'pending' && x.applicantId === user.id
      && x.type === type && (x.itemId || '') === pid && Number(x.qty) === Number(r.qty));
    if (dupReq) return `你已有一条待审批的「${dupReq.itemName} × ${r.qty}」${T}申请，请确认是否需要重复提交`;
    const dupLog = (db.logs || []).find(l => l.type === type && l.person === user.name
      && (l.itemId || '') === pid && Number(l.qty) === Number(r.qty) && String(l.time || '').slice(0, 10) === todayStr);
    if (dupLog) return `你今天已经${T}过「${dupLog.itemName} × ${r.qty}」，请确认是否写错`;
  }
  return '';
}

/* =========================================================
 * 会话与鉴权
 * ========================================================= */
function getToken(request) {
  const auth = request.headers.get('authorization') || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7);
  const url = new URL(request.url);
  return url.searchParams.get('token') || '';
}
function findUserByToken(db, token) {
  if (!token) return null;
  const sess = db.sessions[token];
  if (!sess) return null;
  const u = db.users.find(u => u.id === sess.userId);
  return u || null;
}

/* =========================================================
 * 状态组装（与前端字段一一对应，全部驼峰）
 * ========================================================= */
function pubState(db, u) {
  const seeAll = canIn(u);
  // 兜底：把任何字段统一转字符串（防止 Excel 导入的数字时间戳炸 localeCompare）
  const S = v => (v == null ? '' : String(v));
  let logs = seeAll
    ? db.logs.slice()
    : db.logs.filter(l => l.person === u.name);
  logs.sort((a, b) => S(b.time).localeCompare(S(a.time)));
  logs = logs.slice(0, 1000);

  let requests = seeAll
    ? db.requests.slice()
    : db.requests.filter(r => r.applicant === u.name);
  requests.sort((a, b) => S(b.time).localeCompare(S(a.time)));
  requests = requests.slice(0, 500);

  const items = db.items.slice().sort((a, b) => S(a.code).localeCompare(S(b.code)));

  const st = {
    me: { id: u.id, name: u.name, role: u.role },
    items, requests, logs,
    cats: db.cats,
    serverTime: nowStr(),
  };
  if (isAdmin(u)) {
    st.users = db.users
      .slice()
      .sort((a, b) => S(a.createdAt).localeCompare(S(b.createdAt)))
      .map(x => ({ id: x.id, name: x.name, role: x.role, createdAt: S(x.createdAt) }));
    st.pendingCount = db.requests.filter(r => r.status === 'pending').length;
    st.stocktakes = (db.stocktakes || [])
      .slice().sort((a, b) => S(b.time).localeCompare(S(a.time))).slice(0, 50);
  }
  return st;
}

/* =========================================================
 * 响应工具
 * ========================================================= */
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=UTF-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
    },
  });
}
const ERR = (msg, status = 400) => json({ error: msg }, status);
const needLogin = () => json({ error: '请先登录', needLogin: true }, 401);

/* =========================================================
 * 主处理器：全部 API
 * ========================================================= */
export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, ''); // 去尾部斜杠
  const method = request.method;

  /* CORS 预检 */
  if (method === 'OPTIONS') {
    return new Response(null, {
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type,Authorization',
      },
    });
  }

  /* 存储层选择：优先 KV（若已绑定），否则用 Supabase（若已配置环境变量） */
  let kv = null, kvName = null;
  const kvRes = getKV(env);
  if (kvRes.kv) {
    kv = kvRes.kv; kvName = 'kv(' + kvRes.name + ')';
  } else {
    const sb = makeSupabaseStore(env);
    if (sb) { kv = sb; kvName = 'supabase(' + (env.SUPABASE_BUCKET || 'klf') + ')'; }
  }
  if (!kv) {
    return json({
      error: '云端存储未配置。两种方案任选其一：① 项目设置→KV 存储→绑定命名空间；② 项目设置→环境变量→添加 SUPABASE_URL 和 SUPABASE_KEY',
      hint: 'functions/api/[[default]].js -> 未找到 KV 绑定，也未找到 SUPABASE_URL/SUPABASE_KEY 环境变量',
    }, 500);
  }

  /* 读 body（POST 接口） */
  let body = {};
  if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
    try { body = await request.json(); } catch (e) { body = {}; }
  }

  let db;
  try {
    db = await loadDb(kv);
  } catch (e) {
    return json({
      error: '读取云端存储失败：' + e.message,
      hint: '若使用 Supabase 方案，请检查环境变量 SUPABASE_URL / SUPABASE_KEY 是否正确、存储桶是否已创建',
    }, 500);
  }
  const token = getToken(request);
  const user = findUserByToken(db, token);

  /* ---------- GET /api/health ---------- */
  if (path === '/api/health' && method === 'GET') {
    return json({
      ok: true,
      db: kvName,
      users: db.users.length, items: db.items.length,
      logs: db.logs.length,
      pendingRequests: db.requests.filter(r => r.status === 'pending').length,
      activeSessions: Object.keys(db.sessions).length,
      serverTime: nowStr(),
      platform: 'edgeone-pages',
    });
  }



  /* ---------- POST /api/setup 初始化管理员 ---------- */
  if (path === '/api/setup' && method === 'POST') {
    if (db.users.length > 0) return json({ error: '系统已初始化，请直接登录', needLogin: true }, 400);
    const name = String(body.name || '').trim();
    const pass = String(body.pass || '');
    if (!name) return ERR('请填写姓名');
    if (pass.length < 4) return ERR('密码至少 4 位');
    if (db.users.find(u => u.name === name)) return ERR('该姓名已存在');
    const id = uid();
    const rec = await makePasswordRecord(pass);
    db.users.push({ id, name, pass: rec.hash, salt: rec.salt, role: 'admin', createdAt: today() });
    const tk = newToken();
    db.sessions[tk] = { userId: id, createdAt: nowStr(), lastSeen: nowStr() };
    await saveDb(kv, db);
    const u = db.users.find(x => x.id === id);
    return json({ token: tk, state: pubState(db, u) });
  }

  /* ---------- POST /api/register 自助注册 ---------- */
  if (path === '/api/register' && method === 'POST') {
    if (db.users.length === 0) return ERR('系统尚未初始化，请联系管理员先创建账号');
    const name = String(body.name || '').trim();
    const pass = String(body.pass || '');
    if (!name) return ERR('请填写姓名（如"王老师"）');
    if (pass.length < 4) return ERR('密码至少 4 位');
    if (db.users.find(u => u.name === name)) return ERR('该姓名已注册，请直接登录');
    const id = uid();
    const rec = await makePasswordRecord(pass);
    db.users.push({ id, name, pass: rec.hash, salt: rec.salt, role: 'normal', createdAt: today() });
    const tk = newToken();
    db.sessions[tk] = { userId: id, createdAt: nowStr(), lastSeen: nowStr() };
    await saveDb(kv, db);
    const u = db.users.find(x => x.id === id);
    return json({ token: tk, state: pubState(db, u) });
  }

  /* ---------- POST /api/login 登录 ---------- */
  if (path === '/api/login' && method === 'POST') {
    try {
      const name = String(body.name || '').trim();
      const pass = String(body.pass || '');
      const u = db.users.find(x => x.name === name);
      if (!u) return ERR('用户不存在，请先注册');
      const ok = await verifyPassword(pass, u.salt, u.pass);
      if (!ok) return ERR('密码错误');
      const tk = newToken();
      db.sessions[tk] = { userId: u.id, createdAt: nowStr(), lastSeen: nowStr() };
      await saveDb(kv, db);
      return json({ token: tk, state: pubState(db, u) });
    } catch (e) {
      return json({ error: '服务器开小差了，请稍后再试' }, 500);
    }
  }

  /* ---------- GET /api/state ---------- */
  if (path === '/api/state' && method === 'GET') {
    if (!user) {
      return json({ needLogin: true, needSetup: db.users.length === 0 }, 401);
    }
    // 注意：这里不再回写数据库。每次 GET 都整库写一遍会放大并发覆盖风险，且 lastSeen 未被使用
    return json({ state: pubState(db, user) });
  }

  /* ---------- POST /api/logout ---------- */
  if (path === '/api/logout' && method === 'POST') {
    if (token && db.sessions[token]) {
      delete db.sessions[token];
      await saveDb(kv, db);
    }
    return json({ ok: true });
  }

  /* ---------- POST /api/changepass ---------- */
  if (path === '/api/changepass' && method === 'POST') {
    if (!user) return needLogin();
    const ok = await verifyPassword(String(body.oldPass || ''), user.salt, user.pass);
    if (!ok) return ERR('原密码错误');
    const newPass = String(body.newPass || '');
    if (newPass.length < 4) return ERR('新密码至少 4 位');
    const rec = await makePasswordRecord(newPass);
    user.pass = rec.hash;
    user.salt = rec.salt;
    await saveDb(kv, db);
    return json({ ok: true });
  }

  /* ---------- POST /api/items 物品档案管理（仅管理员） ---------- */
  if (path === '/api/items' && method === 'POST') {
    if (!user) return needLogin();
    if (!isAdmin(user)) return json({ error: '物品档案的新增、编辑、删除仅管理员可操作' }, 403);
    const action = body.action;

    if (action === 'add') {
      const name = String(body.name || '').trim();
      if (!name) return ERR('请填写物品名称');
      const cat = String(body.category || '').trim();
      // 重复建档校验：同分类下同名物品
      if (db.items.find(x => x.name === name && String(x.category || '') === cat)) {
        return ERR('该分类下此物品已存在，请勿重复建档，请直接对现有物品增减数量');
      }
      const catAdd = ensureCat(db, cat);
      const code = nextCode(db);
      const initQty = Math.max(0, Number(body.initQty) || 0);
      const id = uid();
      const item = {
        id, code, name,
        spec: String(body.spec || '').trim(),
        category: catAdd,
        unit: String(body.unit || '').trim() || '件',
        qty: initQty,
        minQty: Math.max(0, Number(body.minQty) || 0),
        needDamage: !!body.needDamage,
        barcode: String(body.barcode || '').trim(),
        location: String(body.location || '').trim(),
        createdAt: today(),
      };
      db.items.push(item);
      db.logs.push({
        id: uid(), time: nowStr(), type: 'file', itemId: id, itemName: name,
        spec: item.spec, unit: item.unit,
        before: 0, qty: 0, after: initQty,
        person: user.name, remark: `新增档案 · 分类：${catAdd || '未分类'}`,
      });
      if (initQty > 0) {
        db.logs.push({
          id: uid(), time: nowStr(), type: 'init', itemId: id, itemName: name,
          spec: item.spec, unit: item.unit,
          before: 0, qty: initQty, after: initQty,
          person: user.name, remark: '期初库存',
        });
      }
      await saveDb(kv, db);
      return json({ ok: true });
    }

    if (action === 'update') {
      const it = db.items.find(x => x.id === body.id);
      if (!it) return ERR('物品不存在');
      const name = String(body.name || '').trim();
      const cat = String(body.category || '').trim();
      if (name) {
        // 重名校验：同分类下其他物品与改名后的名称冲突
        if (db.items.find(x => x.id !== it.id && x.name === name && String(x.category || '') === cat)) {
          return ERR('该分类下此物品已存在，请勿重复建档，请直接对现有物品增减数量');
        }
        it.name = name;
      }
      it.spec = String(body.spec || '').trim();
      it.category = ensureCat(db, cat);
      it.location = String(body.location || '').trim();
      const unit = String(body.unit || '').trim();
      if (unit) it.unit = unit;
      it.minQty = Math.max(0, Number(body.minQty) || 0);
      it.needDamage = !!body.needDamage;
      if (body.barcode !== undefined) it.barcode = String(body.barcode || '').trim();
      db.logs.push({
        id: uid(), time: nowStr(), type: 'file', itemId: it.id, itemName: it.name,
        spec: it.spec, unit: it.unit,
        before: null, qty: 0, after: it.qty,
        person: user.name, remark: `档案修改 · 分类：${it.category || '未分类'}${it.location ? ' · 所在区域：' + it.location : ''} · 预警线：${it.minQty}`,
      });
      await saveDb(kv, db);
      return json({ ok: true });
    }

    if (action === 'batch') {
      // 批量修改所选物品的所在区域 / 分类（留空的字段不修改）
      const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
      if (!ids.length) return ERR('请先选择物品');
      const loc = String(body.location || '').trim();
      const cat = String(body.category || '').trim();
      if (!loc && !cat) return ERR('所在区域和分类至少填写一项');
      if (cat) ensureCat(db, cat);
      let n = 0;
      for (const it of db.items) {
        if (!ids.includes(it.id)) continue;
        if (loc) it.location = loc;
        if (cat) it.category = cat;
        n++;
      }
      if (!n) return ERR('没有匹配的物品');
      db.logs.push({
        id: uid(), time: nowStr(), type: 'file', itemId: '', itemName: `批量修改 ${n} 件物品`,
        spec: '', unit: '',
        before: null, qty: 0, after: null,
        person: user.name,
        remark: `批量修改 · ${loc ? '所在区域：' + loc : ''}${loc && cat ? ' · ' : ''}${cat ? '分类：' + cat : ''}`,
      });
      await saveDb(kv, db);
      return json({ ok: true, count: n });
    }

    if (action === 'delete') {
      const it = db.items.find(x => x.id === body.id);
      db.items = db.items.filter(x => x.id !== body.id);
      if (it) {
        db.logs.push({
          id: uid(), time: nowStr(), type: 'file', itemId: it.id, itemName: it.name,
          spec: it.spec, unit: it.unit,
          before: it.qty, qty: 0, after: 0,
          person: user.name, remark: '档案删除（历史流水保留）',
        });
      }
      await saveDb(kv, db);
      return json({ ok: true });
    }
    return ERR('未知操作');
  }

  /* ---------- POST /api/cats 分类区域管理（仅管理员：新增/重命名/删除） ---------- */
  if (path === '/api/cats' && method === 'POST') {
    if (!user) return needLogin();
    if (!isAdmin(user)) return json({ error: '分类区域管理仅管理员可操作' }, 403);
    const action = body.action;
    const name = String(body.name || '').trim();
    if (action === 'add') {
      if (!name) return ERR('请填写分类名称');
      if (name.length > 20) return ERR('分类名称不能超过 20 个字');
      if (db.cats.includes(name)) return ERR('该分类已存在');
      if (db.cats.length >= 30) return ERR('分类数量已达上限（30 个）');
      db.cats.push(name);
      await saveDb(kv, db);
      return json({ ok: true, cats: db.cats });
    }
    if (action === 'rename') {
      const to = String(body.to || '').trim();
      if (!name || !to) return ERR('参数不完整');
      if (to.length > 20) return ERR('分类名称不能超过 20 个字');
      if (!db.cats.includes(name)) return ERR('原分类不存在');
      if (db.cats.includes(to)) return ERR('目标分类名已存在');
      db.cats = db.cats.map(c => (c === name ? to : c));
      // 同步更新使用该分类的物品
      let n = 0;
      for (const it of db.items) { if (it.category === name) { it.category = to; n++; } }
      await saveDb(kv, db);
      return json({ ok: true, cats: db.cats, affected: n });
    }
    if (action === 'del') {
      if (!db.cats.includes(name)) return ERR('分类不存在');
      if (db.cats.length <= 1) return ERR('至少保留一个分类');
      const inUse = db.items.filter(x => x.category === name).length;
      if (inUse > 0) return ERR(`该分类下还有 ${inUse} 件物品，请先在物品档案中修改它们的分类，再删除此分类`);
      db.cats = db.cats.filter(c => c !== name);
      await saveDb(kv, db);
      return json({ ok: true, cats: db.cats });
    }
    return ERR('未知操作');
  }

  /* ---------- POST /api/inbound 直接入库（支持批量） ---------- */
  if (path === '/api/inbound' && method === 'POST') {
    if (!user) return needLogin();
    if (!canIn(user)) return json({ error: '需要入库/建档权限' }, 403);
    // 兼容单条 {itemId, qty, remark} 和批量 {items: [{itemId | newName, spec, unit, minQty, qty, remark}, ...]}
    // 每行可传 itemId（已有物品）或 newName（新物品，入库时自动建档收进基本信息）
    let items = [];
    if (Array.isArray(body.items) && body.items.length) {
      items = body.items;
    } else if (body.itemId || body.newName) {
      items = [{ itemId: body.itemId, newName: body.newName, spec: body.spec, unit: body.unit, minQty: body.minQty, qty: body.qty, remark: body.remark || '' }];
    }
    if (items.length === 0) return ERR('请至少添加一种入库物品');
    // 归还入库（活动退回）：mode=return 时单据标记「活动退回」
    const isReturn = body.mode === 'return';

    // 重复提交提醒（同一人当天相同物品+数量）
    const dupRows = items.map(row => {
      const newName = String(row.newName || '').trim();
      const it = newName ? null : db.items.find(x => x.id === row.itemId);
      return { itemId: newName ? '' : row.itemId, name: newName || (it ? it.name : ''), qty: Number(row.qty) };
    });
    const dupMsg = findDupMsg(db, user, 'in', dupRows);
    if (dupMsg && !body.confirm) return json({ needConfirm: true, msg: dupMsg });

    // 入库免审批（需求：入库不需要审批）：所有有入库权限的人提交后立即生效
    // 归还入库（活动退回）仍然只能选择库存已有的物品
    const results = [];
    for (const row of items) {
      let it = null;
      let isNew = false;
      const newName = String(row.newName || '').trim();
      if (isReturn && newName) return ERR('归还入库（活动退回）只能选择当前库存已有的物品，新物品请走「正常入库」');
      if (newName) {
        // 新物品：若基本信息里已有同名同规格的物品则直接复用，否则自动建档
        const spec = String(row.spec || '').trim();
        it = db.items.find(x => x.name === newName && String(x.spec || '') === spec);
        if (!it) {
          isNew = true;
          const id = uid();
          it = {
            id, code: nextCode(db),
            name: newName, spec,
            category: ensureCat(db, row.category),
            location: String(row.location || '').trim(),
            unit: String(row.unit || '').trim() || '件',
            qty: 0, minQty: Math.max(0, Number(row.minQty) || 0),
            needDamage: !!row.needDamage,
            barcode: String(row.barcode || '').trim(),
            createdAt: today(),
          };
          db.items.push(it);
        }
      } else {
        it = db.items.find(x => x.id === row.itemId);
        if (!it) return ERR('物品不存在: ' + row.itemId);
      }
      const qty = Number(row.qty);
      if (!qty || qty <= 0) return ERR(`「${it.name}」数量必须大于 0`);
      const before = Number(it.qty);
      const after = before + qty;
      it.qty = after;
      db.logs.push({
        id: uid(), time: nowStr(), type: 'in', sub: isReturn ? 'return' : '', itemId: it.id, itemName: it.name,
        spec: it.spec, unit: it.unit,
        before, qty, after,
        person: user.name,
        remark: (isReturn ? '活动退回 · ' : '') + (isNew ? '新物品建档入库 · ' : '') + String(row.remark || ''),
      });
      results.push({ itemId: it.id, name: it.name, before, after, unit: it.unit, created: isNew });
    }
    await saveDb(kv, db);
    return json({ ok: true, count: results.length, results, mode: isReturn ? 'return' : 'in' });
  }

  /* ---------- POST /api/upload 上传出库照片（base64 → Supabase Storage） ---------- */
  if (path === '/api/upload' && method === 'POST') {
    if (!user) return needLogin();
    const dataUrl = String(body.data || '');
    const m = dataUrl.match(/^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=\s]+)$/);
    if (!m) return ERR('照片格式不正确（仅支持 jpg/png/webp）');
    const ext = m[1] === 'png' ? 'png' : (m[1] === 'webp' ? 'webp' : 'jpg');
    let bytes;
    try {
      const bin = atob(m[2].replace(/\s/g, ''));
      bytes = Uint8Array.from(bin, c => c.charCodeAt(0));
    } catch (e) {
      return ERR('照片数据解码失败，请重拍');
    }
    if (bytes.length < 500) return ERR('照片内容异常，请重拍');
    if (bytes.length > 3 * 1024 * 1024) return ERR('照片超过 3MB，请压缩后再传');
    const baseUrl = String(env.SUPABASE_URL || '').replace(/\/+$/, '');
    const skey = env.SUPABASE_KEY || env.SUPABASE_SERVICE_KEY || '';
    if (!baseUrl || !skey) return ERR('照片存储未配置（SUPABASE_URL/SUPABASE_KEY）', 500);
    const bucket = env.SUPABASE_BUCKET || 'klf';
    const fname = 'photos/' + uid() + randHex(4) + '.' + ext;
    const up = await fetch(baseUrl + '/storage/v1/object/' + bucket + '/' + fname, {
      method: 'POST',
      headers: { apikey: skey, Authorization: 'Bearer ' + skey, 'Content-Type': 'image/' + ext, 'x-upsert': 'true' },
      body: bytes,
    });
    if (!up.ok) {
      const t = await up.text();
      return ERR('照片上传失败 ' + up.status + ': ' + t.slice(0, 120), 500);
    }
    return json({ ok: true, path: fname });
  }

  /* ---------- GET /api/photo?p=photos/xx.jpg 读取照片（登录鉴权代理） ---------- */
  if (path === '/api/photo' && method === 'GET') {
    if (!user) return needLogin();
    const p = String(url.searchParams.get('p') || '');
    if (!/^photos\/[A-Za-z0-9._-]+$/.test(p)) return ERR('照片路径不正确');
    const baseUrl = String(env.SUPABASE_URL || '').replace(/\/+$/, '');
    const skey = env.SUPABASE_KEY || env.SUPABASE_SERVICE_KEY || '';
    if (!baseUrl || !skey) return ERR('照片存储未配置', 500);
    const bucket = env.SUPABASE_BUCKET || 'klf';
    const r2 = await fetch(baseUrl + '/storage/v1/object/authenticated/' + bucket + '/' + p + '?t=' + Date.now(), {
      headers: { apikey: skey, Authorization: 'Bearer ' + skey },
    });
    if (!r2.ok) return ERR('照片不存在或已被删除', 404);
    const ct = r2.headers.get('content-type') || 'image/jpeg';
    return new Response(r2.body, {
      headers: { 'content-type': ct, 'Cache-Control': 'private, max-age=3600' },
    });
  }

  /* ---------- POST /api/req 出库/报损申请（支持批量） ---------- */
  if (path === '/api/req' && method === 'POST') {
    if (!user) return needLogin();
    // 兼容单条 {type, itemId, qty, reason, photo} 和批量 {requests: [{type, itemId, qty, reason, photo}, ...]}
    let rows = [];
    if (Array.isArray(body.requests) && body.requests.length) {
      rows = body.requests;
    } else if (body.type && body.itemId) {
      rows = [{ type: body.type, itemId: body.itemId, qty: body.qty, reason: body.reason || '', photo: body.photo || '' }];
    }
    if (rows.length === 0) return ERR('请至少添加一种申请');
    // 校验 + 需报损物品不可普通出库（只能走报损）
    for (const row of rows) {
      const type = row.type;
      if (type !== 'out' && type !== 'damage') return ERR('类型错误（仅支持出库 / 报损）');
      const it = db.items.find(x => x.id === row.itemId);
      if (!it) return ERR('请选择物品');
      const qty = Number(row.qty);
      if (!qty || qty <= 0) return ERR(`「${it.name}」数量必须大于 0`);
      if (type === 'out' && it.needDamage) return ERR(`「${it.name}」是需要报损的物品，请改用「报损」方式出库`);
    }
    // 重复提交提醒（同一人当天相同物品+数量）
    const dupRows = rows.map(row => {
      const it = db.items.find(x => x.id === row.itemId);
      return { itemId: row.itemId, name: it ? it.name : '', qty: Number(row.qty) };
    });
    const dupMsg = findDupMsg(db, user, rows[0].type, dupRows);
    if (dupMsg && !body.confirm) return json({ needConfirm: true, msg: dupMsg });

    // 管理员：免审批，直接扣库存生效
    if (isAdmin(user)) {
      const results = [];
      for (const row of rows) {
        const it = db.items.find(x => x.id === row.itemId);
        const qty = Number(row.qty);
        if (qty > Number(it.qty)) return ERR(`「${it.name}」库存不足，无法完成出库，请提交采买申请（现存 ${it.qty} ${it.unit}）`);
        const before = Number(it.qty);
        const after = before - qty;
        it.qty = after;
        db.logs.push({
          id: uid(), time: nowStr(), type: row.type, itemId: it.id, itemName: it.name,
          spec: it.spec, unit: it.unit,
          before, qty, after,
          person: user.name,
          remark: `管理员免审批 · ${String(row.reason || '').trim() || (row.type === 'out' ? '出库' : '报损')}`,
        });
        results.push({ itemId: it.id, name: it.name, before, after, unit: it.unit });
      }
      await saveDb(kv, db);
      return json({ ok: true, count: results.length, direct: true, results });
    }
    for (const row of rows) {
      const type = row.type;
      const it = db.items.find(x => x.id === row.itemId);
      const qty = Number(row.qty);
      if (qty > Number(it.qty)) return ERR(`「${it.name}」库存不足，无法完成出库，请提交采买申请（现存 ${it.qty} ${it.unit}）`);
      // 照片字段保留兼容（不再强制：报损无需拍照）
      const photo = String(row.photo || '').trim();
      db.requests.push({
        id: uid(), type, itemId: it.id, itemName: it.name,
        spec: it.spec, unit: it.unit,
        currentQty: Number(it.qty), qty,
        reason: String(row.reason || '').trim(),
        photo,
        applicantId: user.id, applicant: user.name,
        time: nowStr(), status: 'pending',
        approver: '', approveTime: '', note: '', doneTime: '', doneQty: null, doneItemId: '',
      });
    }
    await saveDb(kv, db);
    return json({ ok: true, count: rows.length });
  }

  /* ---------- POST /api/buy 采买申请（支持批量） ---------- */
  if (path === '/api/buy' && method === 'POST') {
    if (!user) return needLogin();
    // 兼容单条 {itemName, spec, unit, qty, reason} 和批量 {items: [{itemName, spec, unit, qty, reason}, ...]}
    let rows = [];
    if (Array.isArray(body.items) && body.items.length) {
      rows = body.items;
    } else if (body.itemName) {
      rows = [{ itemName: body.itemName, spec: body.spec, unit: body.unit, qty: body.qty, reason: body.reason || '' }];
    }
    if (rows.length === 0) return ERR('请至少添加一种采买物品');
    let autoRejected = 0;
    const pendingCount0 = rows.length;
    for (const row of rows) {
      const name = String(row.itemName || '').trim();
      const spec = String(row.spec || '').trim();
      const link = String(row.link || '').trim();
      const qty = Number(row.qty);
      if (!name) return ERR('请填写需要采买的物品名称');
      if (!spec) return ERR(`「${name}」请填写物品规格/规模（如：A4 70g 500张/包）`);
      if (!qty || qty <= 0) return ERR(`「${name}」数量必须大于 0`);
      // 库存校验：物品档案里已有该物品且库存充足 → 系统自动驳回
      const exist = db.items.find(x => x.name === name);
      if (exist && Number(exist.qty) >= qty) {
        db.requests.push({
          id: uid(), type: 'buy', itemId: exist.id, itemName: name,
          spec: exist.spec || spec,
          unit: exist.unit || String(row.unit || '').trim() || '件',
          currentQty: Number(exist.qty), qty,
          reason: String(row.reason || '').trim(),
          link,
          applicantId: user.id, applicant: user.name,
          time: nowStr(), status: 'rejected', approver: '系统', approveTime: nowStr(),
          note: '当前库存充足，请直接出库',
          doneTime: '', doneQty: null, doneItemId: '',
        });
        autoRejected++;
        continue;
      }
      db.requests.push({
        id: uid(), type: 'buy', itemId: '', itemName: name,
        spec,
        unit: String(row.unit || '').trim() || '件',
        currentQty: null, qty,
        reason: String(row.reason || '').trim(),
        link,
        applicantId: user.id, applicant: user.name,
        time: nowStr(), status: 'pending',
        approver: '', approveTime: '', note: '', doneTime: '', doneQty: null, doneItemId: '',
      });
    }
    await saveDb(kv, db);
    return json({ ok: true, count: pendingCount0 - autoRejected, autoRejected });
  }

  /* ---------- POST /api/cancelreq 撤回申请 ---------- */
  if (path === '/api/cancelreq' && method === 'POST') {
    if (!user) return needLogin();
    const r = db.requests.find(x => x.id === body.id);
    if (!r) return ERR('申请不存在');
    if (r.applicantId !== user.id && !isAdmin(user)) return json({ error: '只能撤回自己的申请' }, 403);
    if (r.status !== 'pending') return ERR('仅待审批的申请可撤回');
    db.requests = db.requests.filter(x => x.id !== body.id);
    await saveDb(kv, db);
    return json({ ok: true });
  }

  /* ---------- POST /api/approve 审批 ---------- */
  if (path === '/api/approve' && method === 'POST') {
    if (!user) return needLogin();
    if (!isAdmin(user)) return json({ error: '需要管理员权限' }, 403);

    // 一键审批：批量批准所有待审批申请（库存不足的自动驳回，不入库）
    if (body.action === 'approve_all') {
      const pend = db.requests.filter(x => x.status === 'pending');
      let ok = 0, rejected = 0;
      const notes = [];
      for (const r of pend) {
        try {
          if (r.type === 'buy') {
            r.status = 'approved'; r.approveTime = nowStr(); r.approver = user.name;
            ok++;
          } else if (r.type === 'in') {
            let it = r.itemId ? db.items.find(x => x.id === r.itemId) : null;
            if (!it && r.newItem && r.newItem.name) {
              const nspec = String(r.newItem.spec || '');
              it = db.items.find(x => x.name === r.newItem.name && String(x.spec || '') === nspec);
              if (!it) {
                it = {
                  id: uid(), code: nextCode(db),
                  name: r.newItem.name, spec: nspec,
                  category: ensureCat(db, r.newItem.category),
                  unit: String(r.newItem.unit || '').trim() || '件',
                  qty: 0, minQty: Math.max(0, Number(r.newItem.minQty) || 0),
                  needDamage: !!r.newItem.needDamage,
                  createdAt: today(),
                };
                db.items.push(it);
              }
            }
            if (!it) throw new Error('物品已被删除');
            const before = Number(it.qty);
            it.qty = before + Number(r.qty);
            db.logs.push({
              id: uid(), time: nowStr(), type: 'in', sub: r.sub || '', itemId: it.id, itemName: it.name,
              spec: it.spec, unit: it.unit,
              before, qty: Number(r.qty), after: it.qty,
              person: r.applicant,
              remark: (r.sub === 'return' ? '活动退回 · ' : '') + `一键审批通过 · ${r.reason || '入库'}`,
            });
            r.status = 'approved'; r.approveTime = nowStr(); r.approver = user.name;
            ok++;
          } else if (r.type === 'out' || r.type === 'damage') {
            const it = db.items.find(x => x.id === r.itemId);
            if (!it) throw new Error('物品已被删除');
            if (r.qty > Number(it.qty)) throw new Error(`库存不足（现存 ${it.qty} ${it.unit}）`);
            const before = Number(it.qty);
            it.qty = before - r.qty;
            db.logs.push({
              id: uid(), time: nowStr(), type: r.type, itemId: it.id, itemName: it.name,
              spec: it.spec, unit: it.unit,
              before, qty: r.qty, after: it.qty,
              person: r.applicant,
              remark: `一键审批通过 · ${r.reason || (r.type === 'out' ? '出库' : '报损')}`,
            });
            r.status = 'approved'; r.approveTime = nowStr(); r.approver = user.name;
            ok++;
          } else {
            throw new Error('未知类型');
          }
        } catch (e) {
          r.status = 'rejected'; r.approveTime = nowStr();
          r.approver = user.name; r.note = '一键审批：' + (e && e.message || '自动驳回');
          rejected++;
          notes.push(`${r.itemName}：${e && e.message || '驳回'}`);
        }
      }
      await saveDb(kv, db);
      return json({ ok: true, approved: ok, rejected, notes });
    }

    const r = db.requests.find(x => x.id === body.id);
    if (!r) return ERR('申请不存在');
    if (r.status !== 'pending') return ERR('该申请已处理');
    const action = body.action;

    if (action === 'reject') {
      r.status = 'rejected';
      r.approveTime = nowStr();
      r.approver = user.name;
      r.note = String(body.note || '').trim();
      await saveDb(kv, db);
      return json({ ok: true });
    }

    if (action === 'approve') {
      if (r.type === 'in') {
        // 入库申请：批准后加库存（新物品申请则先自动建档）
        let it = r.itemId ? db.items.find(x => x.id === r.itemId) : null;
        if (!it && r.newItem && r.newItem.name) {
          const nspec = String(r.newItem.spec || '');
          it = db.items.find(x => x.name === r.newItem.name && String(x.spec || '') === nspec);
          if (!it) {
            it = {
              id: uid(), code: nextCode(db),
              name: r.newItem.name, spec: nspec,
              category: ensureCat(db, r.newItem.category),
              unit: String(r.newItem.unit || '').trim() || '件',
              qty: 0, minQty: Math.max(0, Number(r.newItem.minQty) || 0),
              needDamage: !!r.newItem.needDamage,
              createdAt: today(),
            };
            db.items.push(it);
          }
        }
        if (!it) {
          r.status = 'rejected'; r.approveTime = nowStr();
          r.approver = user.name; r.note = '物品已被删除，自动驳回';
          await saveDb(kv, db);
          return ERR('物品已被删除，已自动驳回');
        }
        // 审批时可补填/修正分类与所在区域（管理员在审批页填写）
        const acat = String(body.category || '').trim();
        const aloc = String(body.location || (r.newItem && r.newItem.location) || '').trim();
        if (acat) it.category = ensureCat(db, acat);
        if (aloc) it.location = aloc;
        const before = Number(it.qty);
        const after = before + Number(r.qty);
        it.qty = after;
        db.logs.push({
          id: uid(), time: nowStr(), type: 'in', sub: r.sub || '', itemId: it.id, itemName: it.name,
          spec: it.spec, unit: it.unit,
          before, qty: Number(r.qty), after,
          person: r.applicant,
          remark: (r.sub === 'return' ? '活动退回 · ' : '') + `审批通过 · ${r.reason || '入库'}` + (acat ? ' · 分类：' + acat : '') + (aloc ? ' · 所在区域：' + aloc : ''),
        });
        r.status = 'approved';
        r.approveTime = nowStr();
        r.approver = user.name;
        r.note = String(body.note || '').trim();
        await saveDb(kv, db);
        return json({ ok: true });
      }
      if (r.type === 'out' || r.type === 'damage') {
        const it = db.items.find(x => x.id === r.itemId);
        if (!it) {
          r.status = 'rejected'; r.approveTime = nowStr();
          r.approver = user.name; r.note = '物品已被删除，自动驳回';
          await saveDb(kv, db);
          return ERR('物品已被删除，已自动驳回');
        }
        if (r.qty > Number(it.qty)) {
          r.status = 'rejected'; r.approveTime = nowStr();
          r.approver = user.name; r.note = '库存不足，自动驳回';
          await saveDb(kv, db);
          return ERR(`「${it.name}」库存不足，无法完成出库，请提交采买申请（现存 ${it.qty} ${it.unit}）`);
        }
        const before = Number(it.qty);
        const after = before - r.qty;
        it.qty = after;
        db.logs.push({
          id: uid(), time: nowStr(), type: r.type, itemId: it.id, itemName: it.name,
          spec: it.spec, unit: it.unit,
          before, qty: r.qty, after,
          person: r.applicant,
          remark: `审批通过 · ${r.reason || (r.type === 'out' ? '出库' : '报损')}`,
        });
        r.status = 'approved';
        r.approveTime = nowStr();
        r.approver = user.name;
        r.note = String(body.note || '').trim();
        await saveDb(kv, db);
        return json({ ok: true });
      }
      if (r.type === 'buy') {
        r.status = 'approved';
        r.approveTime = nowStr();
        r.approver = user.name;
        r.note = String(body.note || '').trim();
        await saveDb(kv, db);
        return json({ ok: true });
      }
    }
    return ERR('未知操作');
  }

  /* ---------- POST /api/buydone 采买到货入库 ---------- */
  if (path === '/api/buydone' && method === 'POST') {
    if (!user) return needLogin();
    if (!isAdmin(user)) return json({ error: '需要管理员权限' }, 403);
    const r = db.requests.find(x => x.id === body.id);
    if (!r) return ERR('申请不存在');
    if (r.type !== 'buy') return ERR('不是采买申请');
    if (r.status !== 'approved') return ERR('请先批准该采买申请');
    let it;
    if (body.mode === 'existing') {
      it = db.items.find(x => x.id === body.itemId);
      if (!it) return ERR('请选择物品');
    } else {
      const name = String(body.newName || '').trim();
      if (!name) return ERR('请填写新物品名称');
      const id = uid();
      it = {
        id, code: nextCode(db), name,
        spec: String(body.spec || '').trim(),
        category: ensureCat(db, body.category),
        location: String(body.location || '').trim(),
        unit: String(body.unit || '').trim() || r.unit || '件',
        qty: 0, minQty: Math.max(0, Number(body.minQty) || 0),
        needDamage: !!body.needDamage,
        createdAt: today(),
      };
      db.items.push(it);
    }
    const qty = Number(body.qty) || r.qty;
    if (!qty || qty <= 0) return ERR('入库数量必须大于 0');
    const before = Number(it.qty);
    const after = before + qty;
    it.qty = after;
    db.logs.push({
      id: uid(), time: nowStr(), type: 'in', sub: 'purchase', itemId: it.id, itemName: it.name,
      spec: it.spec, unit: it.unit,
      before, qty, after,
      person: r.applicant,
      remark: `采买入库（申请人：${r.applicant}）`,
    });
    r.status = 'done';
    r.doneTime = nowStr();
    r.doneQty = qty;
    r.doneItemId = it.id;
    await saveDb(kv, db);
    return json({ ok: true });
  }

  /* ---------- POST /api/stocktake 库存盘点（仅管理员，记录永久保存） ---------- */
  if (path === '/api/stocktake' && method === 'POST') {
    if (!user) return needLogin();
    if (!isAdmin(user)) return json({ error: '库存盘点仅管理员可用' }, 403);
    const rows = Array.isArray(body.rows) ? body.rows : [];
    if (rows.length === 0) return ERR('请填写盘点数量');
    const rec = { id: uid(), time: nowStr(), admin: user.name, adminId: user.id, adjusted: !!body.adjust, rows: [] };
    for (const row of rows) {
      const it = db.items.find(x => x.id === row.itemId);
      if (!it) continue;
      const actual = Number(row.actual);
      if (isNaN(actual) || actual < 0) return ERR(`「${it.name}」盘点数量不能为空或负数`);
      const book = Number(it.qty);
      rec.rows.push({ itemId: it.id, itemName: it.name, spec: it.spec || '', unit: it.unit, location: it.location || '', bookQty: book, actualQty: actual, diff: actual - book });
    }
    if (rec.rows.length === 0) return ERR('没有有效的盘点行');
    if (body.adjust) {
      for (const rr of rec.rows) {
        if (rr.diff === 0) continue;
        const it = db.items.find(x => x.id === rr.itemId);
        it.qty = rr.actualQty;
        db.logs.push({
          id: uid(), time: nowStr(), type: 'stocktake', itemId: it.id, itemName: it.name,
          spec: it.spec, unit: it.unit,
          before: rr.bookQty, qty: Math.abs(rr.diff), after: rr.actualQty,
          person: user.name,
          remark: rr.diff > 0 ? `盘盈调账（盘点单 ${rec.time}）` : `盘亏调账（盘点单 ${rec.time}）`,
        });
      }
    }
    db.stocktakes = db.stocktakes || [];
    db.stocktakes.push(rec);
    await saveDb(kv, db);
    return json({ ok: true, id: rec.id, count: rec.rows.length, gain: rec.rows.filter(x => x.diff > 0).length, loss: rec.rows.filter(x => x.diff < 0).length });
  }

  /* ---------- POST /api/users 用户管理（管理员） ---------- */
  if (path === '/api/users' && method === 'POST') {
    if (!user) return needLogin();
    if (!isAdmin(user)) return json({ error: '需要管理员权限' }, 403);
    const action = body.action;

    if (action === 'add') {
      const name = String(body.name || '').trim();
      const pass = String(body.pass || '');
      if (!name) return ERR('请填写姓名');
      if (pass.length < 4) return ERR('密码至少 4 位');
      if (db.users.find(u => u.name === name)) return ERR('该姓名已存在');
      const role = ['normal', 'authorized', 'admin'].includes(body.role) ? body.role : 'normal';
      const rec = await makePasswordRecord(pass);
      db.users.push({ id: uid(), name, pass: rec.hash, salt: rec.salt, role, createdAt: today() });
      await saveDb(kv, db);
      return json({ ok: true });
    }

    if (action === 'role') {
      if (body.userId === user.id) return ERR('不能修改自己的角色');
      const t = db.users.find(u => u.id === body.userId);
      if (!t) return ERR('用户不存在');
      t.role = ['normal', 'authorized', 'admin'].includes(body.role) ? body.role : 'normal';
      await saveDb(kv, db);
      return json({ ok: true });
    }

    if (action === 'resetpass') {
      const t = db.users.find(u => u.id === body.userId);
      if (!t) return ERR('用户不存在');
      const pass = String(body.pass || '');
      if (pass.length < 4) return ERR('密码至少 4 位');
      const rec = await makePasswordRecord(pass);
      t.pass = rec.hash;
      t.salt = rec.salt;
      await saveDb(kv, db);
      return json({ ok: true });
    }

    if (action === 'delete') {
      if (body.userId === user.id) return ERR('不能删除自己');
      db.users = db.users.filter(u => u.id !== body.userId);
      for (const tk of Object.keys(db.sessions)) {
        if (db.sessions[tk].userId === body.userId) delete db.sessions[tk];
      }
      await saveDb(kv, db);
      return json({ ok: true });
    }
    return ERR('未知操作');
  }

  /* ---------- GET /api/backup 备份 ---------- */
  if (path === '/api/backup' && method === 'GET') {
    if (!user) return needLogin();
    if (!isAdmin(user)) return json({ error: '需要管理员权限' }, 403);
    const payload = {
      version: 3,
      platform: 'edgeone-kv',
      exportedAt: nowStr(),
      users: db.users.map(u => ({ id: u.id, name: u.name, role: u.role, createdAt: u.createdAt })),
      items: db.items,
      logs: db.logs,
      requests: db.requests,
      cats: db.cats,
      stocktakes: db.stocktakes || [],
    };
    return new Response(JSON.stringify(payload, null, 2), {
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="keleifei-backup-${today()}.json"`,
        'Access-Control-Allow-Origin': '*',
      },
    });
  }

  /* ---------- POST /api/restore 恢复 ---------- */
  if (path === '/api/restore' && method === 'POST') {
    if (!user) return needLogin();
    if (!isAdmin(user)) return json({ error: '需要管理员权限' }, 403);
    const d = body.data;
    if (!d || !Array.isArray(d.users) || !Array.isArray(d.items) ||
        !Array.isArray(d.logs) || !Array.isArray(d.requests)) {
      return ERR('备份文件格式不正确');
    }
    const newDb = emptyDb();
    newDb.sessions = db.sessions; // 保留现有会话
    for (const u of d.users) {
      const rec = await makePasswordRecord('1234'); // 备份无密码，统一重置为 1234
      newDb.users.push({
        id: u.id || uid(), name: String(u.name || ''), pass: rec.hash, salt: rec.salt,
        role: ['normal', 'authorized', 'admin'].includes(u.role) ? u.role : 'normal',
        createdAt: u.createdAt || today(),
      });
    }
    for (const it of d.items) {
      newDb.items.push({
        id: it.id || uid(), code: it.code || '', name: String(it.name || ''),
        spec: it.spec || '', category: it.category || '',
        location: it.location || '', barcode: it.barcode || '', needDamage: !!it.needDamage,
        unit: it.unit || '件', qty: Number(it.qty) || 0,
        minQty: Number(it.minQty || 0), createdAt: it.createdAt || today(),
      });
    }
    for (const l of d.logs) {
      newDb.logs.push({
        id: l.id || uid(), time: l.time || nowStr(), type: l.type || 'in',
        itemId: l.itemId || '', itemName: String(l.itemName || l.item_name || ''),
        spec: l.spec || '', unit: l.unit || '',
        before: Number(l.before != null ? l.before : l.before_qty) || 0,
        qty: Number(l.qty) || 0,
        after: Number(l.after != null ? l.after : l.after_qty) || 0,
        person: l.person || '', remark: l.remark || '',
      });
    }
    for (const r of d.requests) {
      newDb.requests.push({
        id: r.id || uid(), type: r.type || 'out',
        itemId: r.itemId || r.item_id || '', itemName: String(r.itemName || r.item_name || ''),
        spec: r.spec || '', unit: r.unit || '',
        currentQty: r.currentQty != null ? Number(r.currentQty) : (r.current_qty != null ? Number(r.current_qty) : null),
        qty: Number(r.qty) || 0,
        reason: r.reason || '',
        applicantId: r.applicantId || r.applicant_id || '', applicant: r.applicant || '',
        time: r.time || nowStr(), status: r.status || 'pending',
        approver: r.approver || '', approveTime: r.approveTime || r.approve_time || '',
        note: r.note || '',
        doneTime: r.doneTime || r.done_time || '',
        doneQty: r.doneQty != null ? Number(r.doneQty) : (r.done_qty != null ? Number(r.done_qty) : null),
        doneItemId: r.doneItemId || r.done_item_id || '',
      });
    }
    // 分类列表与盘点记录一并恢复；旧备份没有这两项时保留默认分类
    if (Array.isArray(d.cats) && d.cats.length) {
      newDb.cats = d.cats.map(c => String(c).trim()).filter(Boolean);
    }
    for (const it of newDb.items) { if (it.category) ensureCat(newDb, it.category); }
    if (Array.isArray(d.stocktakes)) {
      newDb.stocktakes = d.stocktakes.filter(x => x && typeof x === 'object');
    }
    await saveDb(kv, newDb);
    return json({ ok: true });
  }

  /* ---------- GET /api/diag 诊断 ---------- */
  if (path === '/api/diag' && method === 'GET') {
    if (!user) return needLogin();
    return json({
      ok: true,
      db: kvName,
      platform: 'edgeone-pages',
      serverTime: nowStr(),
      counts: {
        users: db.users.length,
        items: db.items.length,
        logs: db.logs.length,
        requests: db.requests.length,
        sessions: Object.keys(db.sessions).length,
      },
      me: { id: user.id, name: user.name, role: user.role },
    });
  }

  /* ---------- 404 ---------- */
  if (path.startsWith('/api/')) return ERR('接口不存在', 404);
  return ERR('Not Found', 404);
}
