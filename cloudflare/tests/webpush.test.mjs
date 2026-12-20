// 웹 푸쉬(VAPID) 기기 등록·발송·암호화 검증 — Firebase 없이
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker from '../src/worker.js';

const sqlite = new DatabaseSync(':memory:');
sqlite.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
const DB = {
  prepare(sql) {
    return {
      _args: [],
      bind(...args) { this._args = args; return this; },
      async first() { return sqlite.prepare(sql).get(...this._args) || null; },
      async all() { return { results: sqlite.prepare(sql).all(...this._args) }; },
      async run() { sqlite.prepare(sql).run(...this._args); return {}; },
    };
  },
};
const env = { DB, ASSETS: { fetch: async () => new Response('') } };
async function api(action, payload = {}, token = '') {
  const req = new Request('http://test/api/' + action, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify(payload),
  });
  const res = await worker.fetch(req, env);
  return { status: res.status, body: await res.json() };
}
let pass = 0;
function check(name, cond, extra = '') {
  if (!cond) { console.error('FAIL', name, extra); process.exit(1); }
  pass++; console.log('ok', name);
}
const b64url = (bytes) => Buffer.from(bytes).toString('base64url');
const fromB64url = (s) => new Uint8Array(Buffer.from(s, 'base64url'));

const admin = await api('login', { user: 'admin', pw: 'admin' });
const at = admin.body.token;
check('admin 로그인', admin.status === 200);

// VAPID 공개키 발급 (65바이트 비압축 P-256)
const vk = await api('vapidKey', {}, at);
check('vapidKey 발급', vk.status === 200 && fromB64url(vk.body.publicKey).length === 65, JSON.stringify(vk.body));
const vk2 = await api('vapidKey', {}, at);
check('vapidKey 재사용 동일', vk2.body.publicKey === vk.body.publicKey);

// 가짜 브라우저 구독 만들기
const uaPair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
const uaPub = new Uint8Array(await crypto.subtle.exportKey('raw', uaPair.publicKey));
const authSecret = crypto.getRandomValues(new Uint8Array(16));
const subscription = {
  endpoint: 'https://fcm.googleapis.com/fcm/send/fake-endpoint-123',
  keys: { p256dh: b64url(uaPub), auth: b64url(authSecret) },
};
const reg = await api('registerDevice', { subscription, platform: 'web' }, at);
check('웹 푸쉬 기기 등록', reg.status === 200 && reg.body.devices === 1, JSON.stringify(reg.body));
const reg2 = await api('registerDevice', { subscription, platform: 'web' }, at);
check('같은 기기 재등록 중복 없음', reg2.body.devices === 1, JSON.stringify(reg2.body));

const data = await api('adminData', {}, at);
check('push configured + 기기 1대', data.body.push.configured === true && data.body.push.devices === 1,
  JSON.stringify(data.body.push));

// 푸쉬 발송 가로채기
let captured = null;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  captured = { url, opts };
  return new Response('', { status: 201 });
};
const tp = await api('testPush', {}, at);
globalThis.fetch = realFetch;
check('알림 시험 1대 발송', tp.body.sent === 1, JSON.stringify(tp.body));
check('endpoint로 발송', captured.url === subscription.endpoint);
check('aes128gcm 헤더', captured.opts.headers['Content-Encoding'] === 'aes128gcm');
check('VAPID Authorization 헤더', /^vapid t=.+, k=.+$/.test(captured.opts.headers.Authorization));

// VAPID JWT 서명 검증
const jwt = captured.opts.headers.Authorization.match(/t=([^,]+)/)[1];
const [h, p, sig] = jwt.split('.');
const vapidPubKey = await crypto.subtle.importKey('raw', fromB64url(vk.body.publicKey),
  { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
const sigOk = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, vapidPubKey,
  fromB64url(sig), new TextEncoder().encode(h + '.' + p));
check('VAPID JWT 서명 유효', sigOk);
const claims = JSON.parse(Buffer.from(p, 'base64url').toString());
check('VAPID aud=endpoint origin', claims.aud === 'https://fcm.googleapis.com');

// 페이로드 복호화 (RFC 8291)
const bodyBytes = captured.opts.body;
const salt = bodyBytes.slice(0, 16);
const idlen = bodyBytes[20];
const asPub = bodyBytes.slice(21, 21 + idlen);
const cipher = bodyBytes.slice(21 + idlen);
const asKey = await crypto.subtle.importKey('raw', asPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
const shared = new Uint8Array(await crypto.subtle.deriveBits(
  { name: 'ECDH', public: asKey }, uaPair.privateKey, 256));
async function hkdf(ikm, saltArg, info, len) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: saltArg, info }, key, len * 8));
}
const enc = new TextEncoder();
const keyInfo = new Uint8Array([...enc.encode('WebPush: info\0'), ...uaPub, ...asPub]);
const ikm = await hkdf(shared, authSecret, keyInfo, 32);
const cek = await hkdf(ikm, salt, enc.encode('Content-Encoding: aes128gcm\0'), 16);
const nonce = await hkdf(ikm, salt, enc.encode('Content-Encoding: nonce\0'), 12);
const aesKey = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']);
const plain = new Uint8Array(await crypto.subtle.decrypt(
  { name: 'AES-GCM', iv: nonce, tagLength: 128 }, aesKey, cipher));
const payload = JSON.parse(new TextDecoder().decode(plain.slice(0, -1)));
check('페이로드 복호화 제목', payload.title === '연차관리 알림 시험', JSON.stringify(payload));
check('마지막 바이트 구분자 0x02', plain[plain.length - 1] === 2);

console.log(`\n${pass}개 검사 전부 통과`);
