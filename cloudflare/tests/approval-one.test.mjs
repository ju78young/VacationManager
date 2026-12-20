// 결재 담당 1칸: 담당 승인 한 번으로 승인완료, 양식에 팀장 칸 없음 (가짜 이름만)
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker from '../src/worker.js';

const sqlite = new DatabaseSync(':memory:');
sqlite.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
const DB = { prepare(sql) { return { _args: [],
  bind(...a) { this._args = a; return this; },
  async first() { return sqlite.prepare(sql).get(...this._args) || null; },
  async all() { return { results: sqlite.prepare(sql).all(...this._args) }; },
  async run() { sqlite.prepare(sql).run(...this._args); return {}; } }; } };
const env = { DB, ASSETS: { fetch: async () => new Response('') } };
async function api(action, payload = {}, token = '') {
  const res = await worker.fetch(new Request('http://test/api/' + action, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify(payload) }), env);
  return { status: res.status, body: await res.json() };
}
let pass = 0;
const check = (n, c, x = '') => { if (!c) { console.error('FAIL', n, x); process.exit(1); } pass++; console.log('ok', n); };

const at = (await api('login', { user: 'admin', pw: 'admin' })).body.token;
await api('importEmployees', { employees: [{ name: '김철수', company: '회사A', dept: '부서1', pos: '과장', total: 17 }] }, at);
const et = (await api('login', { user: '김철수', pw: '1234' })).body.token;

const sub = await api('submit', { kind: '연차', start: '2026-12-21', end: '2026-12-21', reason: '개인 사정' }, et);
const dec = await api('decide', { id: sub.body.id, action: 'approve1' }, at);
check('담당 승인 한 번으로 승인완료', dec.body.status === '승인완료', JSON.stringify(dec.body));

const pdf = await (await worker.fetch(new Request('http://test/api/pdf/' + sub.body.id), env)).text();
check('연차계에 담당 칸만', pdf.includes('>담당<') && !pdf.includes('팀장'));
check('연차계 승인 표시', pdf.includes('>승인<'));

const cancel = await api('submit', { cancelOf: sub.body.id, reason: '취소' }, et);
const cdec = await api('decide', { id: cancel.body.id, action: 'approve1' }, at);
check('취소도 담당 승인 한 번으로 완료', cdec.body.status === '승인완료', JSON.stringify(cdec.body));
const data = await api('adminData', {}, at);
check('원래 휴가 취소완료', data.body.requests.find(r => r.id === sub.body.id).status === '취소완료');
check('설정에 팀장 칸 없음', !('approver2' in data.body.settings));
const cpdf = await (await worker.fetch(new Request('http://test/api/pdf/' + cancel.body.id), env)).text();
check('취소양식에 담당 칸만', cpdf.includes('휴가취소신청서') && cpdf.includes('>담당<') && !cpdf.includes('팀장'));

console.log(`\n${pass}개 검사 전부 통과`);
