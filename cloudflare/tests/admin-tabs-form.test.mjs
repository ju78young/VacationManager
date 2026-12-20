// 관리자 탭(선택한 메뉴만 표시) + 원본 연차계 양식 재현 (가짜 이름만)
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker from '../src/worker.js';

let pass = 0;
const check = (n, c, x = '') => { if (!c) { console.error('FAIL', n, x); process.exit(1); } pass++; console.log('ok', n); };

const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
for (const tab of ['day', 'cal', 'reqs', 'lookup', 'emps', 'settings'])
  check(`탭 버튼 ${tab}`, html.includes(`data-admin-tab-btn="${tab}"`) && html.includes(`showAdminTab('${tab}')`));
check('휴가조회 기본 숨김', html.includes('class="card tab-hidden" id="cardLookup" data-admin-tab="lookup"'));
check('직원관리 기본 숨김', html.includes('class="card tab-hidden" id="cardEmps" data-admin-tab="emps"'));
check('그날 휴가자만 기본 표시', html.includes('class="card" id="cardDay" data-admin-tab="day"'));
check('탭 전환 함수', html.includes('function showAdminTab(tab)') && html.includes("classList.toggle('tab-hidden'"));
check('휴가조회 회사 필터', html.includes('id="lkCompany"') && html.includes('전체 회사'));
check('휴가조회 회사별 구분', html.includes('groups[c]') && html.includes("e.company===comp"));
check('결재 대기는 신청 목록 탭으로', html.includes("$('fltStatus').value='대기'") && html.includes("goCard('cardReqs')"));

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
const at = (await api('login', { user: 'admin', pw: 'admin' })).body.token;
await api('importEmployees', { employees: [{ name: '김철수', company: '㈜우진', dept: '경리팀', pos: '과장', total: 17 }] }, at);
const et = (await api('login', { user: '김철수', pw: '1234' })).body.token;
const sub = await api('submit', { kind: '연차', start: '2026-12-21', end: '2026-12-21', reason: '개인 사정', evidence: '' }, et);
await api('decide', { id: sub.body.id, action: 'approve1' }, at);
const pdf = await (await worker.fetch(new Request('http://test/api/pdf/' + sub.body.id), env)).text();

// 원본 양식 항목 그대로
for (const t of ['연 차 계', '>소속<', '>직위<', '>성명<', '>구분<', '>사유<', '>기간<', '>증빙서류<',
  '상기 본인은 아래와 같은 사유로 인하여 연차계를 제출하오니 재가하여 주시기 바랍니다.',
  '- 아 래 -', '반차(0.5일)', '연차(1일)', '기타 (', '성 명 :', '(인)', '(주)우진디엠씨'])
  check(`원본 양식: ${t}`, pdf.includes(t));
check('구분 연차 체크', pdf.includes('☑ 연차(1일)') && pdf.includes('□ 반차(0.5일)'));
check('기간 원본 표기', pdf.includes('2026년 12월 21일 ~ 2026년 12월 21일'));
check('소속·직위·성명 값', pdf.includes('>경리팀<') && pdf.includes('>과장<') && pdf.includes('>김철수<'));
// 지시받은 변경만
check('담당 1칸, 팀장 없음', pdf.includes('>담당<') && !pdf.includes('팀장') && pdf.includes('>승인<'));
check('관리번호 좌상단(제목보다 앞)', pdf.indexOf('관리번호') >= 0 && pdf.indexOf('관리번호') < pdf.indexOf('연 차 계'));
check('임의 항목 없음(연차현황·회사명 칸)', !pdf.includes('연차현황') && !pdf.includes('>회사명<') && !pdf.includes('사용 일수'));

console.log(`\n${pass}개 검사 전부 통과`);

// --- 직원 관리자 지정 (가짜 이름만, 실명은 서버 데이터에만) ---
check('직원관리에 관리자 지정 버튼', html.includes('관리자로 지정') && html.includes('setEmployeeAdmin'));
check('관리자·직원 화면 전환', html.includes('toggleView') && html.includes('직원 화면으로'));
const data1 = await api('adminData', {}, at);
const empId = data1.body.employees[0].id;
const des = await api('setEmployeeAdmin', { id: empId, isAdmin: true }, at);
check('관리자 지정 성공', des.body.ok && des.body.isAdmin === true);
const relogin = await api('login', { user: '김철수', pw: '1234' });
check('지정 직원은 자기 아이디로 관리자 로그인', relogin.body.role === 'admin' && relogin.body.isEmployee === true);
const dt = relogin.body.token;
const data2 = await api('adminData', {}, dt);
check('지정 직원 관리자 데이터 접근', Array.isArray(data2.body.employees));
check('담당 결재자로 설정됨', data2.body.settings.approver1 === '김철수');
check('직원 목록에 관리자 표시', data2.body.employees[0].isAdmin === true);
const sub2 = await api('submit', { kind: '반차', start: '2026-12-22', end: '2026-12-22', reason: '병원' }, dt);
check('지정 직원 본인 신청도 가능', !!sub2.body.id, JSON.stringify(sub2.body));
const dec2 = await api('decide', { id: sub2.body.id, action: 'approve1' }, dt);
check('지정 직원 결재 가능', dec2.body.status === '승인완료');
const reg = await api('registerDevice', { deviceToken: 'demo-token-1', platform: 'android' }, dt);
check('지정 직원 알림 기기 등록 가능', reg.body.ok === true, JSON.stringify(reg.body));
await api('setEmployeeAdmin', { id: empId, isAdmin: false }, at);
const relogin2 = await api('login', { user: '김철수', pw: '1234' });
check('해제 후 일반 직원 로그인', relogin2.body.role === 'employee');
console.log(`\n관리자 지정 포함 총 ${pass}개 검사 전부 통과`);
