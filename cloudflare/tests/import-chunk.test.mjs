// 엑셀 가져오기 나눠 처리 검증: 155명을 10명씩 보내도 끊기지 않고
// 동명이인(묶음 경계에 걸친 경우 포함) 이름1·이름2 규칙 유지 (가짜 이름만 사용)
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import assert from 'node:assert';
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
  async batch(stmts) { for (const s of stmts) await s.run(); },
};
const env = { DB, ASSETS: { fetch: async () => new Response('') } };
async function api(action, payload = {}, token = '') {
  const res = await worker.fetch(new Request('http://test/api/' + action, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify(payload),
  }), env);
  return { status: res.status, body: await res.json() };
}

const at = (await api('login', { user: 'admin', pw: 'admin' })).body.token;
assert.ok(at, 'admin 로그인');

// 가짜 155명: 9번째와 11번째가 동명이인이라 10명 묶음 경계에 걸린다
const rows = Array.from({ length: 155 }, (_, i) => ({
  name: '직원' + (i + 1), company: '회사A', dept: '부서' + (i % 5), pos: '미화', total: 15, usedBase: 0,
}));
rows[8] = { ...rows[8], name: '김철수', dept: '부서1' };
rows[10] = { ...rows[10], name: '김철수', dept: '부서2' };

const nameCounts = {};
rows.forEach(r => { nameCounts[r.name] = (nameCounts[r.name] || 0) + 1; });

// 한 번에 155명 보내면 서버가 거부 (시간제한 방지)
const tooBig = await api('importEmployees', { employees: rows, nameCounts }, at);
assert.equal(tooBig.status, 400, '큰 묶음 거부');

// 화면과 같은 방식: 10명씩 나눠 전송
let added = 0, updated = 0;
const nameSeen = {};
for (let i = 0; i < rows.length; i += 10) {
  const chunk = rows.slice(i, i + 10);
  const r = await api('importEmployees', { employees: chunk, nameCounts, nameSeen }, at);
  assert.equal(r.status, 200, '묶음 ' + i + ' ' + JSON.stringify(r.body));
  added += r.body.added; updated += r.body.updated;
  chunk.forEach(e => { nameSeen[e.name] = (nameSeen[e.name] || 0) + 1; });
}
assert.equal(added, 155);
assert.equal(updated, 0);

const data = await api('adminData', {}, at);
assert.equal(data.body.employees.length, 155);
const users = data.body.employees.map(e => e.user);
assert.ok(users.includes('김철수1') && users.includes('김철수2'), '경계 동명이인 이름1·이름2: ' + users.filter(u => u.startsWith('김')));
assert.ok(!users.includes('김철수'), '숫자 없는 동명이인 아이디 없음');
assert.equal(new Set(users).size, 155, '아이디 중복 없음');

// 다시 나눠 가져와도 중복 없이 갱신만
let added2 = 0, updated2 = 0;
const nameSeen2 = {};
for (let i = 0; i < rows.length; i += 10) {
  const chunk = rows.slice(i, i + 10);
  const r = await api('importEmployees', { employees: chunk, nameCounts, nameSeen: nameSeen2 }, at);
  added2 += r.body.added; updated2 += r.body.updated;
  chunk.forEach(e => { nameSeen2[e.name] = (nameSeen2[e.name] || 0) + 1; });
}
assert.equal(added2, 0);
assert.equal(updated2, 155);
assert.equal((await api('adminData', {}, at)).body.employees.length, 155);

// 초기 비밀번호 로그인 확인
assert.equal((await api('login', { user: '김철수2', pw: '1234' })).status, 200);

// 화면이 10명씩 나눠 보내는지 확인
const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
assert.ok(html.includes('i+=10'), '화면 10명씩 분할');
assert.ok(html.includes('nameCounts'), '화면 전체 동명이인 수 전송');

console.log('import-chunk.test.mjs 통과 (155명 분할 가져오기)');
