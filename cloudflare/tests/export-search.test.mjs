// 엑셀 내보내기·검색·오늘 휴가자 명단 로직 테스트 (가짜 이름만 사용)
import fs from 'node:fs';
import assert from 'node:assert';

const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');

// 화면 요소 존재
for (const id of ['cardDay', 'dayPick', 'dayList', 'fltQ', 'fltFrom', 'fltTo']) {
  assert.ok(html.includes(`id="${id}"`), id + ' 없음');
}
for (const fn of ['exportExcel', 'exportReqs', 'exportDay', 'exportLookup', 'exportEmps', 'renderDayList', 'filteredReqs']) {
  assert.ok(html.includes('function ' + fn), fn + ' 없음');
}
assert.ok((html.match(/엑셀 내보내기/g) || []).length >= 4, '엑셀 내보내기 버튼 부족');

// 순수 함수 추출해 실행
function extract(name) {
  const start = html.indexOf('function ' + name + '(');
  assert.ok(start >= 0, name);
  let depth = 0, i = html.indexOf('{', start);
  for (let j = i; j < html.length; j++) {
    if (html[j] === '{') depth++;
    if (html[j] === '}' && --depth === 0) return html.slice(start, j + 1);
  }
  throw new Error(name + ' 추출 실패');
}
const code = ['onDate', 'dayWho', 'reqMatches', 'reqExportRows'].map(extract).join('\n');
const { dayWho, reqMatches, reqExportRows } = new Function(code + ';return {dayWho,reqMatches,reqExportRows}')();

const reqs = [
  { name: '김철수', user: '김철수1', company: '(주)우진디엠씨', dept: '부서1', pos: '소장', kind: '연차', etc: '', start: '2026-12-21', end: '2026-12-23', days: 3, reason: '개인', status: '승인완료', rejectReason: '', createdAt: '2026-12-20T01:00:00Z' },
  { name: '이영희', user: '이영희', company: '선우종합관리', dept: '부서2', pos: '미화', kind: '반차', etc: '', start: '2026-12-22', end: '2026-12-22', days: 0.5, reason: '병원', status: '대기', rejectReason: '', createdAt: '2026-12-20T02:00:00Z' },
  { name: '박민수', user: '박민수', company: '(주)강동비엠씨', dept: '부서3', pos: '경비', kind: '연차', etc: '', start: '2026-12-22', end: '2026-12-22', days: 1, reason: '', status: '반려', rejectReason: '인원', createdAt: '2026-12-19T02:00:00Z' },
];

// 오늘 휴가자 명단(날짜 선택): 반려 제외, 기간 겹침 포함
assert.deepEqual(dayWho(reqs, '2026-12-22').map(r => r.name), ['김철수', '이영희']);
assert.deepEqual(dayWho(reqs, '2026-12-24'), []);

// 이름/회사/날짜 검색 + 기간 겹침
assert.equal(reqMatches(reqs[0], '김철수', '', '', ''), true);
assert.equal(reqMatches(reqs[0], '우진디엠씨', '', '', ''), true);
assert.equal(reqMatches(reqs[0], '2026-12-21', '', '', ''), true);
assert.equal(reqMatches(reqs[0], '선우', '', '', ''), false);
assert.equal(reqMatches(reqs[0], '', '2026-12-23', '2026-12-31', ''), true);
assert.equal(reqMatches(reqs[0], '', '2026-12-24', '', ''), false);
assert.equal(reqMatches(reqs[1], '', '', '', '승인완료'), false);

// 엑셀 행 변환
const rows = reqExportRows(reqs.slice(0, 1));
assert.equal(rows[0]['신청자'], '김철수');
assert.equal(rows[0]['회사명'], '(주)우진디엠씨');
assert.equal(rows[0]['시작일'], '2026-12-21');
assert.equal(rows[0]['신청일'], '2026-12-20');

console.log('export-search.test.mjs 통과');
