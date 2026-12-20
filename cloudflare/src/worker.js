// VacationManager Cloudflare Worker: D1(데이터) + R2(증빙 파일) + Firebase 푸쉬
// 실명 명부는 코드에 없다. 관리자 화면 엑셀 가져오기로 D1에만 저장된다.
const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const randHex = (n = 16) => hex(crypto.getRandomValues(new Uint8Array(n)).buffer);

async function hashPw(salt, pw) {
  const key = await crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: enc.encode(salt), iterations: 100000, hash: 'SHA-256' }, key, 256);
  return hex(bits);
}
async function sha256(s) { return hex(await crypto.subtle.digest('SHA-256', enc.encode(s))); }
const json = (obj, status = 200) => new Response(JSON.stringify(obj),
  { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
const err = (msg, status = 400) => json({ error: msg }, status);

async function settings(db) {
  const { results } = await db.prepare('SELECT key,value FROM settings').all();
  return Object.fromEntries(results.map(r => [r.key, r.value]));
}
async function setSetting(db, key, value) {
  await db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=?')
    .bind(key, value, value).run();
}
async function newSession(db, user, role) {
  const token = randHex(32);
  const expires = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
  await db.prepare('INSERT INTO sessions(token_hash,user,role,expires) VALUES(?,?,?,?)')
    .bind(await sha256(token), user, role, expires).run();
  return token;
}
async function auth(req, db, role) {
  const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) throw new Error('로그인이 필요합니다.');
  const s = await db.prepare('SELECT * FROM sessions WHERE token_hash=?').bind(await sha256(token)).first();
  if (!s || new Date(s.expires) < new Date()) throw new Error('로그인이 만료됐습니다. 다시 로그인해 주세요.');
  if (role && s.role !== role) throw new Error('권한이 없습니다.');
  return s;
}

// 회사명 풀네임 매핑: 엑셀 짧은 표기 -> 신청서에 표시할 풀네임
// 강동비엠씨는 (주) 붙은 표기와 안 붙은 표기를 목록대로 구분해 유지
function fullCompany(v) {
  const raw = String(v || '').trim();
  const k = raw.replace(/\s+/g, '').replace(/㈜/g, '(주)');
  const map = {
    '(주)우진': '(주)우진디엠씨', '우진': '(주)우진디엠씨',
    '(주)우진디엠씨': '(주)우진디엠씨', '우진디엠씨': '(주)우진디엠씨',
    '(주)우진경기': '(주)우진디엠씨 경기지점', '우진경기': '(주)우진디엠씨 경기지점',
    '(주)우진디엠씨경기지점': '(주)우진디엠씨 경기지점', '우진디엠씨경기지점': '(주)우진디엠씨 경기지점',
    '(주)강동': '(주)강동비엠씨', '(주)강동비엠씨': '(주)강동비엠씨',
    '강동': '강동비엠씨', '강동비엠씨': '강동비엠씨',
    '선우': '선우종합관리', '선우종합관리': '선우종합관리',
  };
  return map[k] || raw;
}
const empPublic = e => ({ id: e.id, user: e.user, name: e.name, company: fullCompany(e.company), dept: e.dept,
  pos: e.pos, total: e.total, usedBase: e.used_base, mustChange: !!e.must_change, isAdmin: !!e.is_admin });
const reqPublic = r => ({ id: r.id, empId: r.emp_id, user: r.user, name: r.name, company: fullCompany(r.company),
  dept: r.dept, pos: r.pos, kind: r.kind, etc: r.etc, start: r.start, end: r.end, days: r.days,
  reason: r.reason, evidence: r.evidence, status: r.status, rejectReason: r.reject_reason,
  cancelOf: r.cancel_of || '', createdAt: r.created_at, decidedAt: r.decided_at || '', pdfUrl: '/api/pdf/' + r.id,
  attachmentUrl: r.attachment_key ? '/api/attachment/' + r.id : '' });

function calcDays(kind, start, end, manual) {
  if (kind === '반차') return 0.5;
  if (kind === '기타') return Number(manual) || 0;
  let d = new Date(start + 'T00:00:00Z'), last = new Date(end + 'T00:00:00Z'), n = 0;
  while (d <= last) { const w = d.getUTCDay(); if (w !== 0 && w !== 6) n++; d.setUTCDate(d.getUTCDate() + 1); }
  return n;
}
async function balance(db, emp, year) {
  const row = await db.prepare(
    "SELECT COALESCE(SUM(days),0) used, COUNT(*) cnt FROM requests WHERE emp_id=? AND status='승인완료' AND kind<>'휴가취소' AND substr(start,1,4)=?")
    .bind(emp.id, String(year)).first();
  const used = (emp.used_base || 0) + (row.used || 0);
  return { total: emp.total, used, remain: emp.total - used, count: row.cnt };
}

// 직원 아이디 = 한글 이름. 동명이인은 이름1, 이름2… / 초기 비밀번호 1234
const INITIAL_PW = '1234';
const normName = v => String(v || '').replace(/\s+/g, '').trim();
const isNameId = (user, name) => {
  const u = normName(user), n = normName(name);
  return u === n || (u.startsWith(n) && /^\d+$/.test(u.slice(n.length)));
};
function makeNameId(name, taken, forceSuffix) {
  const base = normName(name) || '직원';
  if (!forceSuffix && base !== 'admin' && !taken.has(base)) return base;
  let i = 1;
  while (taken.has(base + i)) i++;
  return base + i;
}

// ---------- Firebase 푸쉬 (FCM HTTP v1) ----------
const b64url = (input) => {
  const bytes = typeof input === 'string' ? enc.encode(input) : new Uint8Array(input);
  let s = ''; bytes.forEach(b => s += String.fromCharCode(b));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
async function fcmToken(env) {
  if (!env.FCM_PROJECT_ID || !env.FCM_CLIENT_EMAIL || !env.FCM_PRIVATE_KEY) return null;
  const now = Math.floor(Date.now() / 1000);
  const unsigned = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' })) + '.' +
    b64url(JSON.stringify({ iss: env.FCM_CLIENT_EMAIL,
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }));
  const pem = env.FCM_PRIVATE_KEY.replace(/\\n/g, '\n')
    .replace(/-----BEGIN PRIVATE KEY-----/, '').replace(/-----END PRIVATE KEY-----/, '').replace(/\s/g, '');
  const der = Uint8Array.from(atob(pem), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der.buffer,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(unsigned));
  const jwt = unsigned + '.' + b64url(sig);
  const resp = await fetch('https://oauth2.googleapis.com/token', { method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=' + jwt });
  const data = await resp.json();
  return data.access_token || null;
}

// ---------- 웹 푸쉬 (VAPID, Firebase 없이 브라우저로 직접 발송) ----------
const b64urlToBytes = (str) => {
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - str.length % 4) % 4);
  return Uint8Array.from(atob(b64), c => c.charCodeAt(0));
};
const bytesToB64url = (bytes) => b64url(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
async function hkdf(ikm, salt, info, len) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt, info }, key, len * 8));
}
async function getVapid(db) {
  const set = await settings(db);
  if (set.vapidPriv && set.vapidPub) return { priv: JSON.parse(set.vapidPriv), pub: set.vapidPub };
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const priv = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const pubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const pub = bytesToB64url(pubRaw);
  await setSetting(db, 'vapidPriv', JSON.stringify(priv));
  await setSetting(db, 'vapidPub', pub);
  return { priv, pub };
}
async function vapidJwt(vapid, endpoint) {
  const aud = new URL(endpoint).origin;
  const unsigned = b64url(JSON.stringify({ typ: 'JWT', alg: 'ES256' })) + '.' +
    b64url(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600,
      sub: 'mailto:admin@vacation-manager.invalid' }));
  const key = await crypto.subtle.importKey('jwk', vapid.priv,
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(unsigned));
  return unsigned + '.' + bytesToB64url(new Uint8Array(sig));
}
async function encryptWebPush(sub, payload) {
  const uaPub = b64urlToBytes(sub.keys.p256dh);
  const auth = b64urlToBytes(sub.keys.auth);
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'ECDH', public: uaKey }, pair.privateKey, 256));
  const keyInfo = new Uint8Array([...enc.encode('WebPush: info\0'), ...uaPub, ...asPub]);
  const ikm = await hkdf(shared, auth, keyInfo, 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(ikm, salt, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(ikm, salt, enc.encode('Content-Encoding: nonce\0'), 12);
  const aesKey = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const plain = new Uint8Array([...enc.encode(payload), 2]); // 마지막 레코드 구분자
  const cipher = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce, tagLength: 128 }, aesKey, plain));
  const header = new Uint8Array(16 + 4 + 1 + 65);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096);
  header[20] = 65;
  header.set(asPub, 21);
  return new Uint8Array([...header, ...cipher]);
}
async function sendWebPush(db, sub, title, body) {
  const vapid = await getVapid(db);
  const payload = JSON.stringify({ title, body, url: '/' });
  const resp = await fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      TTL: '86400', Urgency: 'high',
      'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream',
      Authorization: `vapid t=${await vapidJwt(vapid, sub.endpoint)}, k=${vapid.pub}`,
    },
    body: await encryptWebPush(sub, payload),
  });
  return resp;
}

async function sendPush(env, db, title, body) {
  const { results: devices } = await db.prepare('SELECT token, sub FROM devices').all();
  if (!devices.length) return 0;
  let sent = 0;
  // 웹 푸쉬 기기 (브라우저 등록) — Firebase 없이 바로 발송
  for (const d of devices.filter(x => x.sub)) {
    try {
      const resp = await sendWebPush(db, JSON.parse(d.sub), title, body);
      if (resp.ok || resp.status === 201) sent++;
      else if (resp.status === 404 || resp.status === 410)
        await db.prepare('DELETE FROM devices WHERE token=?').bind(d.token).run();
    } catch (e) { /* 한 기기 실패해도 나머지는 계속 */ }
  }
  const fcmDevices = devices.filter(x => !x.sub);
  if (!fcmDevices.length) return sent;
  const access = await fcmToken(env).catch(() => null);
  if (!access) return sent;
  for (const d of fcmDevices) {
    const resp = await fetch(`https://fcm.googleapis.com/v1/projects/${env.FCM_PROJECT_ID}/messages:send`, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + access, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: { token: d.token,
        notification: { title, body },
        android: { priority: 'high', notification: { channel_id: 'vacation' } },
        webpush: { notification: { title, body } } } }) });
    if (resp.ok) sent++;
    else if (resp.status === 404) await db.prepare('DELETE FROM devices WHERE token=?').bind(d.token).run();
  }
  return sent;
}
const pushConfigured = env => true; // 웹 푸쉬는 항상 가능, FCM은 설정 시 추가

// ---------- 신청서 양식 (인쇄/PDF 저장용) ----------
const escHtml = s => String(s ?? '').replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function formHtml(r, set, bal) {
  // 사용자가 준 원본 연차계 양식(upload.pdf) 그대로 재현.
  // 바꾼 것은 지시받은 것만: 팀장 결재란 제거(담당 1칸), 관리번호 좌상단, 하단 여백 축소.
  const d = new Date(r.created_at || Date.now());
  const mgmtNo = d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') +
    String(d.getDate()).padStart(2, '0') + '-' + String(r.id || '').slice(0, 8).toUpperCase();
  const cancel = r.kind === '휴가취소';
  const title = cancel ? '휴가취소신청서' : '연차계';
  const ap1 = (r.status === '담당승인' || r.status === '승인완료') ? '승인'
    : r.status === '반려' ? '반려' : '';
  const fmt = v => { const m = String(v || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
    return m ? `${m[1]}년 ${Number(m[2])}월 ${Number(m[3])}일` : escHtml(v); };
  const chk = k => (r.kind === k ? '☑' : '□');
  const etcText = r.kind === '기타'
    ? escHtml(r.etc || '') + (r.days ? ` ${escHtml(r.days)}일` : '') : '';
  const company = fullCompany(r.company || set.company || '');
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>
*{box-sizing:border-box}
body{font-family:"Malgun Gothic","Apple SD Gothic Neo",sans-serif;color:#111;margin:0;background:#eef2f5}
.toolbar{max-width:210mm;margin:14px auto 0;padding:0 14px}
.toolbar button{padding:12px 22px;font-size:16px;font-weight:700;cursor:pointer;border-radius:10px;border:1px solid #0369a1;background:#0369a1;color:#fff;min-height:48px}
.sheet{background:#fff;width:210mm;max-width:calc(100% - 20px);min-height:297mm;margin:14px auto 24px;
  padding:12mm 18mm 10mm;display:flex;flex-direction:column;box-shadow:0 2px 14px rgba(0,0,0,.14)}
.mgmt{align-self:flex-start;font-size:12px;color:#333;margin-bottom:4mm}
.head{display:flex;align-items:flex-end;justify-content:space-between;gap:8mm;margin-bottom:7mm}
h1{font-size:30px;letter-spacing:14px;margin:0;font-weight:800;white-space:nowrap}
h1.cancel{font-size:25px;letter-spacing:4px}
table{width:100%;border-collapse:collapse;table-layout:fixed}
th,td{border:1px solid #222;padding:2.6mm 3mm;font-size:14.5px;line-height:1.45;font-weight:400}
th{background:#e9ebf7;text-align:center}
td{text-align:center;word-break:break-all}
.approve{width:24mm;flex:none}
.approve th{background:#f2f2f2;padding:1.6mm 0;font-size:13px;letter-spacing:6px;text-indent:6px}
.approve td{height:15mm;font-size:16px;font-weight:700}
.who th{width:30mm;letter-spacing:10px;text-indent:10px}
.who th.pos{width:30mm}
.intro{text-align:center;font-size:14.5px;margin:7mm 0 6mm}
.below{text-align:center;font-size:14.5px;letter-spacing:10px;text-indent:10px;margin:0 0 6mm}
.main{flex:1;display:flex}
.main table{height:100%}
.main th{width:30mm;letter-spacing:10px;text-indent:10px;vertical-align:middle}
.main th.no-sp{letter-spacing:0;text-indent:0}
.main tr.kind td{letter-spacing:1px}
.main tr.reason td{height:62mm;vertical-align:middle;white-space:pre-wrap}
.main tr.period td{letter-spacing:2px}
.main tr.evidence td{height:16mm;vertical-align:middle}
.foot{margin-top:9mm;text-align:center}
.foot .date{font-size:15px;margin:0 0 12mm}
.foot .name{font-size:15px;text-align:right;margin:0 0 8mm;letter-spacing:4px}
.foot .name u{text-decoration:none;border-bottom:1px solid #222;padding:0 8mm 1mm;letter-spacing:2px}
.foot .company{font-size:28px;font-weight:800;margin:0;letter-spacing:3px}
@page{size:A4;margin:0}
@media print{
  body{background:#fff}.toolbar{display:none}
  .sheet{width:210mm;height:296mm;overflow:hidden;min-height:0;max-width:none;margin:0;box-shadow:none;
    padding:12mm 18mm 10mm;page-break-after:avoid}
}
@media(max-width:700px){
  .sheet{min-height:0;padding:18px 14px 22px}
  h1{font-size:24px;letter-spacing:8px}h1.cancel{font-size:19px;letter-spacing:2px}
  th,td{padding:10px 6px;font-size:13.5px}.who th,.main th{width:82px;letter-spacing:4px;text-indent:4px}
  .main tr.reason td{height:120px}
}
</style></head><body>
<div class="toolbar"><button onclick="window.print()">인쇄 / PDF로 저장</button></div>
<div class="sheet">
<div class="mgmt">관리번호&nbsp; ${escHtml(mgmtNo)}</div>
<div class="head">
<h1${cancel ? ' class="cancel"' : ''}>${cancel ? '휴가취소신청서' : '연 차 계'}</h1>
<table class="approve"><tr><th>담당</th></tr><tr><td>${ap1}</td></tr></table>
</div>
<table class="who">
<tr><th>소속</th><td>${escHtml(r.dept)}</td><th class="pos">직위</th><td>${escHtml(r.pos)}</td></tr>
<tr><th>성명</th><td colspan="3">${escHtml(r.name)}</td></tr>
</table>
<p class="intro">상기 본인은 아래와 같은 사유로 인하여 ${cancel ? '휴가취소를 신청' : '연차계를 제출'}하오니 재가하여 주시기 바랍니다.</p>
<p class="below">- 아 래 -</p>
<div class="main"><table>
<tr class="kind"><th>구분</th><td>${chk('반차')} 반차(0.5일)&emsp;${chk('연차')} 연차(1일)&emsp;${chk('기타')} 기타 ( ${etcText} )</td></tr>
<tr class="reason"><th>사유</th><td>${escHtml(r.reason)}</td></tr>
<tr class="period"><th>기간</th><td>${fmt(r.start)} ~ ${fmt(r.end)}</td></tr>
<tr class="evidence"><th class="no-sp">증빙서류</th><td>${escHtml(r.evidence)}</td></tr>
</table></div>
<div class="foot">
<p class="date">${d.getFullYear()}년&emsp;${d.getMonth() + 1}월&emsp;${d.getDate()}일</p>
<p class="name">성 명 : <u>${escHtml(r.name)}</u>(인)</p>
<p class="company">${escHtml(company)}</p>
</div>
</div></body></html>`;
}
// ---------- 첫 실행 시 데이터베이스 자동 준비 (schema.sql 수동 실행 불필요) ----------
// Promise를 전역에 저장하면 다른 요청에서 재사용돼 Cloudflare cross-request 오류가 난다.
// 완료 여부(boolean)만 기억하고, 초기화는 각 요청 안에서 실행한다.
let schemaDone = false;
async function ensureSchema(db) {
  if (schemaDone) return;
  {
      const stmts = [
        `CREATE TABLE IF NOT EXISTS employees (
          id TEXT PRIMARY KEY, user TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
          company TEXT DEFAULT '', dept TEXT DEFAULT '', pos TEXT DEFAULT '',
          total REAL DEFAULT 0, used_base REAL DEFAULT 0,
          pw_hash TEXT NOT NULL, salt TEXT NOT NULL,
          must_change INTEGER DEFAULT 1, active INTEGER DEFAULT 1, is_admin INTEGER DEFAULT 0)`,
        `CREATE TABLE IF NOT EXISTS requests (
          id TEXT PRIMARY KEY, emp_id TEXT, user TEXT, name TEXT, company TEXT,
          dept TEXT, pos TEXT, kind TEXT, etc TEXT, start TEXT, end TEXT,
          days REAL, reason TEXT, evidence TEXT, status TEXT DEFAULT '대기',
          reject_reason TEXT DEFAULT '', created_at TEXT, decided_at TEXT DEFAULT '',
          attachment_key TEXT DEFAULT '', attachment_name TEXT DEFAULT '', cancel_of TEXT DEFAULT '')`,
        `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)`,
        `CREATE TABLE IF NOT EXISTS devices (
          token TEXT PRIMARY KEY, platform TEXT DEFAULT '', user TEXT, updated_at TEXT)`,
        `CREATE TABLE IF NOT EXISTS sessions (
          token_hash TEXT PRIMARY KEY, user TEXT, role TEXT, expires TEXT)`,
        // 관리자 초기 로그인 admin / admin (로그인 후 꼭 변경)
        `INSERT OR IGNORE INTO settings(key,value) VALUES
          ('adminSalt','7fc3f4845cde8adcc588a04921a5a51c'),
          ('adminPwHash','86acf6bd9833cac9467994c1453a90538fc809f77cd7abe2c8759da1dcdba7ee'),
          ('approver1','담당'), ('company','')`,
      ];
      for (const sql of stmts) await db.prepare(sql).run();
      try { await db.prepare("ALTER TABLE requests ADD COLUMN cancel_of TEXT DEFAULT ''").run(); } catch (e) {}
      try { await db.prepare("ALTER TABLE employees ADD COLUMN is_admin INTEGER DEFAULT 0").run(); } catch (e) {}
      try { await db.prepare("ALTER TABLE devices ADD COLUMN sub TEXT DEFAULT ''").run(); } catch (e) {}
      // 결재는 담당 1칸만: 예전에 담당 승인까지 된 건은 승인완료로 마무리한다
      await db.prepare("UPDATE requests SET status='승인완료' WHERE status='담당승인'").run();
      await db.prepare(`UPDATE requests SET status='취소완료' WHERE status='승인완료' AND kind<>'휴가취소'
        AND id IN (SELECT cancel_of FROM requests WHERE kind='휴가취소' AND status='승인완료')`).run();
    schemaDone = true;
  }
}

// ---------- API ----------
async function handleApi(req, env, action) {
  const db = env.DB;
  const p = req.method === 'POST' ? await req.json().catch(() => ({})) : {};
  switch (action) {
    case 'login': {
      const user = normName(p.user), pw = String(p.pw || '');
      if (user === 'admin') {
        const set = await settings(db);
        if (await hashPw(set.adminSalt, pw) !== set.adminPwHash) return err('관리자 비밀번호가 틀렸습니다.', 401);
        return json({ token: await newSession(db, 'admin', 'admin'), role: 'admin' });
      }
      const emp = await db.prepare('SELECT * FROM employees WHERE user=? AND active=1').bind(user).first();
      if (!emp || await hashPw(emp.salt, pw) !== emp.pw_hash) return err('아이디 또는 비밀번호가 틀렸습니다.', 401);
      // 관리자로 지정된 직원은 자기 아이디로 로그인해도 관리자 권한 (직원 화면도 함께 사용)
      const role = emp.is_admin ? 'admin' : 'employee';
      return json({ token: await newSession(db, user, role), role, isEmployee: true, employee: empPublic(emp) });
    }
    case 'me': {
      const s = await auth(req, db);
      if (s.role === 'admin' && s.user === 'admin') return json({ role: 'admin' });
      const emp = await db.prepare('SELECT * FROM employees WHERE user=?').bind(s.user).first();
      if (!emp) return err('직원 정보를 찾을 수 없습니다.', 404);
      const { results } = await db.prepare('SELECT * FROM requests WHERE user=? ORDER BY created_at DESC').bind(s.user).all();
      return json({ role: s.role, isEmployee: true, employee: empPublic(emp),
        balance: await balance(db, emp, new Date().getFullYear()), requests: results.map(reqPublic) });
    }
    case 'submit': {
      const s = await auth(req, db);
      if (s.user === 'admin') return err('권한이 없습니다.');
      const emp = await db.prepare('SELECT * FROM employees WHERE user=?').bind(s.user).first();
      if (!emp) return err('직원 정보를 찾을 수 없습니다.', 404);
      if (p.cancelOf) {
        const orig = await db.prepare('SELECT * FROM requests WHERE id=?').bind(p.cancelOf).first();
        if (!orig || orig.user !== emp.user) return err('취소할 신청서를 찾을 수 없습니다.', 404);
        if (!['승인완료','대기'].includes(orig.status) || orig.kind === '휴가취소')
          return err('대기·승인완료된 휴가만 취소 신청할 수 있습니다.');
        const dup = await db.prepare(
          "SELECT id FROM requests WHERE cancel_of=? AND status='대기'").bind(orig.id).first();
        if (dup) return err('이미 취소 신청이 결재 대기 중입니다.');
        const cid = crypto.randomUUID();
        await db.prepare(`INSERT INTO requests(id,emp_id,user,name,company,dept,pos,kind,etc,start,end,days,reason,evidence,status,created_at,attachment_key,attachment_name,cancel_of)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?, '대기', ?,'','',?)`)
          .bind(cid, emp.id, emp.user, emp.name, fullCompany(emp.company), emp.dept, emp.pos,
            '휴가취소', orig.kind, orig.start, orig.end, orig.days,
            p.reason || '휴가 취소 신청', '', new Date().toISOString(), orig.id).run();
        const pushSent = await sendPush(env, db, '새 휴가 취소 신청',
          `${emp.name}님 ${orig.start} ~ ${orig.end} (${orig.days}일) 취소 신청이 들어왔습니다.`).catch(() => 0);
        return json({ ok: true, id: cid, pushSent });
      }
      if (!p.start || !p.end || p.end < p.start) return err('날짜를 확인해 주세요.');
      const days = calcDays(p.kind, p.start, p.end, p.days);
      if (!(days > 0)) return err('사용 일수가 0입니다. 날짜를 확인해 주세요.');
      const id = crypto.randomUUID();
      let attKey = '', attName = '';
      if (p.fileBase64 && p.fileName && env.FILES) {
        attKey = 'attachments/' + id + '/' + p.fileName; attName = p.fileName;
        const bytes = Uint8Array.from(atob(p.fileBase64), c => c.charCodeAt(0));
        await env.FILES.put(attKey, bytes, { httpMetadata: { contentType: p.fileType || 'application/octet-stream' } });
      }
      await db.prepare(`INSERT INTO requests(id,emp_id,user,name,company,dept,pos,kind,etc,start,end,days,reason,evidence,status,created_at,attachment_key,attachment_name)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?, '대기', ?,?,?)`)
        .bind(id, emp.id, emp.user, emp.name, fullCompany(emp.company), emp.dept, emp.pos, p.kind, p.etc || '',
          p.start, p.end, days, p.reason || '', p.evidence || '', new Date().toISOString(), attKey, attName).run();
      const pushSent = await sendPush(env, db, '새 연차 신청',
        `${emp.name}님 ${p.start} ~ ${p.end} (${days}일) 신청이 들어왔습니다.`).catch(() => 0);
      return json({ ok: true, id, pushSent });
    }
    case 'changePassword': {
      const s = await auth(req, db);
      if (!p.newPw || String(p.newPw).length < 4) return err('새 비밀번호는 4자 이상으로 해 주세요.');
      const salt = randHex();
      if (s.role === 'admin' && s.user === 'admin') {
        const set = await settings(db);
        if (await hashPw(set.adminSalt, p.currentPw) !== set.adminPwHash) return err('지금 비밀번호가 틀렸습니다.', 401);
        await setSetting(db, 'adminSalt', salt);
        await setSetting(db, 'adminPwHash', await hashPw(salt, p.newPw));
      } else {
        const emp = await db.prepare('SELECT * FROM employees WHERE user=?').bind(s.user).first();
        if (!emp || await hashPw(emp.salt, p.currentPw) !== emp.pw_hash) return err('지금 비밀번호가 틀렸습니다.', 401);
        if (p.newPw === emp.user || p.newPw === INITIAL_PW) return err('초기 비밀번호(1234)와 다른 비밀번호로 해 주세요.');
        await db.prepare('UPDATE employees SET salt=?,pw_hash=?,must_change=0 WHERE id=?')
          .bind(salt, await hashPw(salt, p.newPw), emp.id).run();
      }
      return json({ ok: true });
    }
    case 'adminData': {
      await auth(req, db, 'admin');
      const set = await settings(db);
      const emps = await db.prepare('SELECT * FROM employees WHERE active=1 ORDER BY user').all();
      const reqs = await db.prepare('SELECT * FROM requests ORDER BY created_at DESC').all();
      const dev = await db.prepare('SELECT COUNT(*) c FROM devices').first();
      return json({ employees: emps.results.map(empPublic), requests: reqs.results.map(reqPublic),
        settings: { approver1: set.approver1 || '담당', company: set.company || '' },
        push: { configured: pushConfigured(env), devices: dev.c } });
    }
    case 'decide': {
      await auth(req, db, 'admin');
      const r = await db.prepare('SELECT * FROM requests WHERE id=?').bind(p.id).first();
      if (!r) return err('신청서를 찾을 수 없습니다.', 404);
      if (p.action === 'delete') {
        await db.prepare('DELETE FROM requests WHERE id=?').bind(p.id).run();
        return json({ ok: true });
      }
      let status = r.status;
      // 담당 승인 한 번으로 승인완료 (approve2는 예전 화면 호환용)
      if ((p.action === 'approve1' || p.action === 'approve2') && (status === '대기' || status === '담당승인')) status = '승인완료';
      else if (p.action === 'reject') status = '반려';
      else return err('지금 상태에서는 할 수 없는 결재입니다.');
      await db.prepare('UPDATE requests SET status=?,reject_reason=?,decided_at=? WHERE id=?')
        .bind(status, p.reason || r.reject_reason || '', new Date().toISOString(), p.id).run();
      if (status === '승인완료' && r.kind === '휴가취소' && r.cancel_of) {
        // 취소 승인: 원래 휴가를 취소완료로 바꿔 연차 카운터에서 빠지게 한다
        await db.prepare("UPDATE requests SET status='취소완료',decided_at=? WHERE id=?")
          .bind(new Date().toISOString(), r.cancel_of).run();
      }
      return json({ ok: true, status });
    }
    case 'saveEmployee': {
      await auth(req, db, 'admin');
      const e = p.employee || {};
      e.name = String(e.name || '').trim();
      e.company = fullCompany(e.company);
      e.user = normName(e.user);
      if (!e.name) return err('성명을 입력해 주세요.');
      const { results: all } = await db.prepare('SELECT * FROM employees').all();
      const existing = e.id ? all.find(x => String(x.id) === String(e.id)) : null;
      if (e.id && !existing) return err('직원 정보를 찾을 수 없습니다.', 404);
      if (!e.user) {
        // 아이디를 비우면 성명 그대로, 동명이인이 있으면 이름1, 이름2…
        const taken = new Set(all.filter(x => !existing || x.id !== existing.id).map(x => x.user));
        taken.add('admin');
        const sameName = all.some(x => (!existing || x.id !== existing.id) && normName(x.name) === normName(e.name));
        e.user = makeNameId(e.name, taken, sameName);
      }
      const clash = all.find(x => x.user === e.user && (!existing || x.id !== existing.id));
      if (clash || e.user === 'admin') return err('이미 쓰는 아이디입니다. 동명이인은 이름1, 이름2처럼 숫자를 붙여 주세요.');
      if (existing) {
        await db.prepare('UPDATE employees SET name=?,user=?,company=?,dept=?,pos=?,total=?,used_base=?,active=1 WHERE id=?')
          .bind(e.name, e.user, e.company || '', e.dept || '', e.pos || '',
            Number(e.total) || 0, Number(e.usedBase) || 0, existing.id).run();
        if (e.pw) {
          const salt = randHex();
          await db.prepare('UPDATE employees SET salt=?,pw_hash=?,must_change=1 WHERE id=?')
            .bind(salt, await hashPw(salt, e.pw), existing.id).run();
        }
      } else {
        const salt = randHex(), pw = e.pw || INITIAL_PW;
        await db.prepare(`INSERT INTO employees(id,user,name,company,dept,pos,total,used_base,pw_hash,salt,must_change,active)
          VALUES(?,?,?,?,?,?,?,?,?,?,1,1)`)
          .bind(crypto.randomUUID(), e.user, e.name, e.company || '', e.dept || '', e.pos || '',
            Number(e.total) || 0, Number(e.usedBase) || 0, await hashPw(salt, pw), salt).run();
      }
      return json({ ok: true, user: e.user });
    }
    case 'deleteEmployee': {
      await auth(req, db, 'admin');
      await db.prepare('UPDATE employees SET active=0 WHERE id=?').bind(p.id).run();
      return json({ ok: true });
    }
    case 'setEmployeeAdmin': {
      await auth(req, db, 'admin');
      const emp = await db.prepare('SELECT * FROM employees WHERE id=? AND active=1').bind(p.id).first();
      if (!emp) return err('직원 정보를 찾을 수 없습니다.', 404);
      const on = p.isAdmin ? 1 : 0;
      await db.prepare('UPDATE employees SET is_admin=? WHERE id=?').bind(on, emp.id).run();
      // 지정된 직원이 담당 결재자. 알림은 그 직원이 자기 기기에서 등록하면 그 기기로 간다.
      if (on) await setSetting(db, 'approver1', emp.name);
      return json({ ok: true, isAdmin: !!on, name: emp.name });
    }
    case 'importEmployees': {
      await auth(req, db, 'admin');
      const list = (p.employees || []).filter(item => normName(item.name));
      if (!list.length) return err('가져올 직원 행이 없습니다.');
      // 155명을 한 번에 보내면 비밀번호 해싱(100000회 반복) 때문에 Worker 시간제한에 끊긴다.
      // 화면에서 10명씩 나눠 보내도록 하고, 서버도 큰 묶음은 받지 않는다.
      if (list.length > 25) return err('한 번에 너무 많습니다. 10명씩 나눠 가져와 주세요.');
      const { results: existing } = await db.prepare('SELECT * FROM employees').all();
      const taken = new Set(existing.map(e => e.user));
      taken.add('admin');
      // 엑셀 전체 기준 동명이인 수 (나눠 보내도 이름1·이름2 규칙이 유지되도록 화면이 전체 수를 함께 보낸다)
      const nameCounts = {};
      if (p.nameCounts && typeof p.nameCounts === 'object') {
        for (const [k, v] of Object.entries(p.nameCounts)) {
          const n = normName(k), c = Number(v) || 0;
          if (n && c > 0) nameCounts[n] = c;
        }
      }
      list.forEach(item => {
        const n = normName(item.name);
        nameCounts[n] = Math.max(nameCounts[n] || 0,
          list.filter(x => normName(x.name) === n).length);
      });
      // 초기 비밀번호 해싱은 병렬로 미리 계산 (순차로 하면 묶음 안에서도 느리다)
      const preHash = await Promise.all(list.map(async () => {
        const salt = randHex();
        return { salt, hash: await hashPw(salt, INITIAL_PW) };
      }));
      const matchedIds = new Set();
      const writes = [];
      let added = 0, updated = 0;
      for (let idx = 0; idx < list.length; idx++) {
        const item = list[idx];
        item.name = String(item.name).trim();
        item.company = fullCompany(item.company);
        // 이전 묶음에서 이미 처리한 동명이인(nameSeen)은 건너뛴다.
        // 안 그러면 다음 묶음의 동명이인이 앞사람을 갱신해 버려 인원이 줄어든다.
        const seenBefore = Math.max(0, Number((p.nameSeen || {})[normName(item.name)]) || 0);
        const sameName = existing
          .filter(e => normName(e.name) === normName(item.name))
          .sort((a, b) => String(a.user).localeCompare(String(b.user), 'ko', { numeric: true }))
          .slice(seenBefore)
          .filter(e => !matchedIds.has(e.id));
        // 같은 이름 중 회사·부서·직책이 가장 많이 맞는 사람을 같은 직원으로 본다 (재가져오기 시 아이디·비밀번호 유지)
        const score = e => (fullCompany(e.company) === item.company ? 4 : 0) +
          ((e.dept || '') === (item.dept || '') ? 2 : 0) + ((e.pos || '') === (item.pos || '') ? 1 : 0);
        sameName.sort((a, b) => score(b) - score(a));
        const found = sameName[0] || null;
        if (found) {
          matchedIds.add(found.id);
          let user = found.user;
          if (!isNameId(user, item.name)) {
            // 예전 user01식 아이디는 한글 이름 아이디로 바꾼다
            taken.delete(user);
            user = makeNameId(item.name, taken, nameCounts[normName(item.name)] > 1);
            taken.add(user);
            if (found.must_change) {
              writes.push(db.prepare('UPDATE employees SET user=?,salt=?,pw_hash=?,must_change=1 WHERE id=?')
                .bind(user, preHash[idx].salt, preHash[idx].hash, found.id));
            } else {
              writes.push(db.prepare('UPDATE employees SET user=? WHERE id=?').bind(user, found.id));
            }
            found.user = user;
          }
          writes.push(db.prepare('UPDATE employees SET company=?,dept=?,pos=?,total=?,used_base=?,active=1 WHERE id=?')
            .bind(item.company || '', item.dept || '', item.pos || '',
              Number(item.total) || 0, Number(item.usedBase) || 0, found.id));
          updated++;
        } else {
          const user = makeNameId(item.name, taken, nameCounts[normName(item.name)] > 1);
          taken.add(user);
          const emp = { id: crypto.randomUUID(), user, name: item.name, company: item.company || '',
            dept: item.dept || '', pos: item.pos || '' };
          writes.push(db.prepare(`INSERT INTO employees(id,user,name,company,dept,pos,total,used_base,pw_hash,salt,must_change,active)
            VALUES(?,?,?,?,?,?,?,?,?,?,1,1)`)
            .bind(emp.id, user, item.name, item.company || '', item.dept || '', item.pos || '',
              Number(item.total) || 0, Number(item.usedBase) || 0, preHash[idx].hash, preHash[idx].salt));
          existing.push(emp);
          matchedIds.add(emp.id);
          added++;
        }
      }
      // D1 일괄 실행 (테스트용 가짜 DB처럼 batch가 없으면 하나씩)
      if (typeof db.batch === 'function') await db.batch(writes);
      else for (const stmt of writes) await stmt.run();
      return json({ added, updated });
    }
    case 'adminSettings': {
      await auth(req, db, 'admin');
      if (p.approver1) await setSetting(db, 'approver1', p.approver1);
      if (p.company !== undefined) await setSetting(db, 'company', p.company);
      return json({ ok: true });
    }
    case 'vapidKey': {
      await auth(req, db, 'admin');
      const vapid = await getVapid(db);
      return json({ publicKey: vapid.pub });
    }
    case 'registerDevice': {
      const s = await auth(req, db, 'admin');
      const now = new Date().toISOString();
      if (p.subscription && p.subscription.endpoint && p.subscription.keys) {
        // 브라우저 웹 푸쉬 구독
        await db.prepare(`INSERT INTO devices(token,platform,user,updated_at,sub) VALUES(?,?,?,?,?)
          ON CONFLICT(token) DO UPDATE SET platform=?,user=?,updated_at=?,sub=?`)
          .bind(p.subscription.endpoint, p.platform || 'web', s.user, now, JSON.stringify(p.subscription),
            p.platform || 'web', s.user, now, JSON.stringify(p.subscription)).run();
        const dev = await db.prepare('SELECT COUNT(*) c FROM devices').first();
        return json({ ok: true, devices: dev.c });
      }
      if (!p.deviceToken) return err('기기 토큰이 없습니다.');
      await db.prepare(`INSERT INTO devices(token,platform,user,updated_at) VALUES(?,?,?,?)
        ON CONFLICT(token) DO UPDATE SET platform=?,user=?,updated_at=?`)
        .bind(p.deviceToken, p.platform || '', s.user, now,
          p.platform || '', s.user, now).run();
      return json({ ok: true });
    }
    case 'testPush': {
      await auth(req, db, 'admin');
      return json({ sent: await sendPush(env, db, '연차관리 알림 시험', '담당자 기기로 알림이 도착했습니다.') });
    }
    default: return err('알 수 없는 요청입니다.', 404);
  }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    try {
      if (url.pathname.startsWith('/api/')) await ensureSchema(env.DB);
      if (url.pathname.startsWith('/api/pdf/')) {
        const id = url.pathname.slice('/api/pdf/'.length);
        const r = await env.DB.prepare('SELECT * FROM requests WHERE id=?').bind(id).first();
        if (!r) return err('신청서를 찾을 수 없습니다.', 404);
        const emp = await env.DB.prepare('SELECT * FROM employees WHERE id=?').bind(r.emp_id).first();
        const bal = emp ? await balance(env.DB, emp, String(r.start).slice(0, 4)) : null;
        return new Response(formHtml(r, await settings(env.DB), bal),
          { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      }
      if (url.pathname.startsWith('/api/attachment/')) {
        const id = url.pathname.slice('/api/attachment/'.length);
        const r = await env.DB.prepare('SELECT * FROM requests WHERE id=?').bind(id).first();
        if (!r || !r.attachment_key || !env.FILES) return err('첨부 파일이 없습니다.', 404);
        const obj = await env.FILES.get(r.attachment_key);
        if (!obj) return err('첨부 파일이 없습니다.', 404);
        return new Response(obj.body, { headers: {
          'Content-Type': obj.httpMetadata?.contentType || 'application/octet-stream',
          'Content-Disposition': 'attachment; filename*=UTF-8\'\'' + encodeURIComponent(r.attachment_name || 'file') } });
      }
      if (url.pathname.startsWith('/api/')) {
        return await handleApi(req, env, url.pathname.slice('/api/'.length));
      }
      return env.ASSETS.fetch(req);
    } catch (e) {
      return err(e.message || '서버 오류', /로그인|권한/.test(e.message || '') ? 401 : 500);
    }
  }
};
