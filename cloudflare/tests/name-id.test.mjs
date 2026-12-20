// 한글 이름 아이디 / 동명이인 이름1·이름2 / 초기 비밀번호 1234 검증 (가짜 이름만 사용)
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

// 관리자 admin/admin 유지
const admin = await api('login', { user: 'admin', pw: 'admin' });
check('admin/admin 로그인', admin.status === 200 && admin.body.role === 'admin', JSON.stringify(admin.body));
const at = admin.body.token;

// 엑셀 가져오기: 동명이인 2명 + 유일 이름 + 공백 있는 이름
const rows = [
  { name: '김철수', company: '회사A', dept: '부서1', pos: '소장', total: 17, usedBase: 0 },
  { name: '김철수', company: '회사B', dept: '부서2', pos: '미화', total: 16, usedBase: 0 },
  { name: '이영희', company: '회사A', dept: '부서1', pos: '경비', total: 15, usedBase: 0 },
  { name: ' 박 민수 ', company: '회사C', dept: '부서3', pos: '기사', total: 15, usedBase: 0 },
];
const imp = await api('importEmployees', { employees: rows }, at);
check('가져오기 4명 추가', imp.body.added === 4 && imp.body.updated === 0, JSON.stringify(imp.body));

const data = await api('adminData', {}, at);
const users = data.body.employees.map(e => e.user).sort();
check('아이디 김철수1·김철수2·이영희·박민수',
  JSON.stringify(users) === JSON.stringify(['김철수1', '김철수2', '박민수', '이영희'].sort()), users.join(','));

// 전부 초기 비밀번호 1234 로 로그인
for (const u of ['김철수1', '김철수2', '이영희', '박민수']) {
  const r = await api('login', { user: u, pw: '1234' });
  check(u + ' / 1234 로그인', r.status === 200 && r.body.employee.mustChange === true);
}
// 공백 넣고 입력해도 로그인
const spaced = await api('login', { user: '김 철수 1', pw: '1234' });
check('공백 섞인 아이디도 로그인', spaced.status === 200);

// 본인 비밀번호 변경
const emp1 = await api('login', { user: '김철수1', pw: '1234' });
const ch = await api('changePassword', { currentPw: '1234', newPw: 'mynewpw1' }, emp1.body.token);
check('비밀번호 변경', ch.status === 200, JSON.stringify(ch.body));
check('새 비밀번호 로그인', (await api('login', { user: '김철수1', pw: 'mynewpw1' })).status === 200);
check('옛 1234 거부', (await api('login', { user: '김철수1', pw: '1234' })).status === 401);
const emp2 = await api('login', { user: '김철수2', pw: '1234' });
check('1234로 다시 변경 거부',
  (await api('changePassword', { currentPw: '1234', newPw: '1234' }, emp2.body.token)).status === 400);

// 다시 가져오기: 아이디·바꾼 비밀번호 유지, 중복 추가 없음
const imp2 = await api('importEmployees', { employees: rows }, at);
check('재가져오기 갱신만', imp2.body.added === 0 && imp2.body.updated === 4, JSON.stringify(imp2.body));
check('재가져오기 후 바꾼 비밀번호 유지', (await api('login', { user: '김철수1', pw: 'mynewpw1' })).status === 200);
check('재가져오기 후 김철수2는 여전히 1234', (await api('login', { user: '김철수2', pw: '1234' })).status === 200);

// 수동 등록: 아이디 비우면 이름, 동명이인이면 다음 번호
const m1 = await api('saveEmployee', { employee: { name: '홍길동', user: '', company: '회사A', total: 15 } }, at);
check('수동 등록 아이디=이름', m1.body.user === '홍길동', JSON.stringify(m1.body));
check('수동 등록 초기 비밀번호 1234', (await api('login', { user: '홍길동', pw: '1234' })).status === 200);
const m2 = await api('saveEmployee', { employee: { name: '김철수', user: '', company: '회사D', total: 15 } }, at);
check('수동 동명이인 김철수3', m2.body.user === '김철수3', JSON.stringify(m2.body));
const clash = await api('saveEmployee', { employee: { name: '다른사람', user: '김철수1', total: 15 } }, at);
check('중복 아이디 거부', clash.status === 400, JSON.stringify(clash.body));


// 회사명 풀네임 매핑 (엑셀 짧은 표기 -> 풀네임, 강동비엠씨 두 표기 유지)
const compRows = [
  { name: '회사확인1', company: '㈜우진', total: 15 },
  { name: '회사확인2', company: '㈜우진경기', total: 15 },
  { name: '회사확인3', company: '㈜강동', total: 15 },
  { name: '회사확인4', company: '강동비엠씨', total: 15 },
  { name: '회사확인5', company: '선우', total: 15 },
];
await api('importEmployees', { employees: compRows }, at);
const compData = await api('adminData', {}, at);
const compOf = n => compData.body.employees.find(e => e.name === n)?.company;
check('㈜우진 -> (주)우진디엠씨', compOf('회사확인1') === '(주)우진디엠씨', compOf('회사확인1'));
check('㈜우진경기 -> (주)우진디엠씨 경기지점', compOf('회사확인2') === '(주)우진디엠씨 경기지점', compOf('회사확인2'));
check('㈜강동 -> (주)강동비엠씨', compOf('회사확인3') === '(주)강동비엠씨', compOf('회사확인3'));
check('강동비엠씨 표기 유지', compOf('회사확인4') === '강동비엠씨', compOf('회사확인4'));
check('선우 -> 선우종합관리', compOf('회사확인5') === '선우종합관리', compOf('회사확인5'));

console.log(`\n${pass}개 검사 전부 통과`);
