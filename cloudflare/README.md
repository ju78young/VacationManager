# VacationManager — Cloudflare 무료 + Firebase 푸쉬

관리자 컴퓨터가 꺼져 있어도 신청·확인·담당자 폰 푸쉬알림이 되는 구조입니다.

## 구조

- **Cloudflare Workers** (무료): 화면 + 서버. 주소 예: `https://vacation-manager.<계정>.workers.dev`
- **Cloudflare D1** (무료): 직원 명부·신청서·설정 저장
- **Cloudflare R2** (무료 구간): 증빙 첨부 파일 저장
- **Firebase Cloud Messaging** (무료): 담당자 폰 푸쉬알림 (컴퓨터 꺼져 있어도 도착)
- GitHub는 코드 공유용. **실명 명부는 저장소에 없고 D1에만** 들어갑니다
- 컴퓨터 exe / 폰 APK는 이 주소를 여는 껍데기 + (APK는) 푸쉬 수신

## 기능

- 관리자 `admin`/`admin` 초기 로그인 (폰·컴퓨터 어디서든, 로그인 후 변경 권장)
- 직원 아이디는 한글 이름 그대로 (동명이인은 이름1, 이름2), 초기 비밀번호 전부 `1234`, 로그인 후 본인이 변경 가능
- 엑셀 명부 가져오기: 사업장→회사명(짧은 표기는 풀네임으로 자동 변환 — ㈜우진→(주)우진디엠씨, ㈜우진경기→(주)우진디엠씨 경기지점, ㈜강동→(주)강동비엠씨, 강동비엠씨는 표기 유지, 선우→선우종합관리), 건물명/부서→부서, 직책/업무→직책, 총 발생연차→총 연차
- 직원마다 회사명, 결재 2칸(담당→팀장), 반려 사유
- 오늘 휴가자·그날 휴가자 명단(날짜 선택)·월 달력·휴가 조회(개인별 횟수/사용일자/남은 일수)
- 신청 목록 이름·회사·날짜 검색 + 기간(겹침) 필터, 신청 목록/그날 명단/휴가 조회/직원 명단 엑셀(.xlsx) 내보내기
- 신청서 양식 화면에서 인쇄/PDF 저장, 증빙 파일 첨부
- 제출 즉시 담당자 등록 기기 전체로 동시 푸쉬

## 한계

- 신청서 PDF는 양식 화면에서 [인쇄/PDF로 저장]으로 만듭니다.
  서버에서 자동 PDF 파일로 쌓이지는 않습니다 (Cloudflare 무료 환경에서 한글 PDF 생성 제한).
- 신청서 양식 링크는 추측 불가능한 긴 번호로 열립니다. 링크를 아는 사람은 볼 수 있으니 공유 주의.
- Cloudflare 무료: Workers 하루 10만 요청, D1·R2 무료 구간 — 직원 150명 규모에 충분합니다.
- `admin/admin`, 직원 초기 비밀번호 `1234`는 꼭 바꾸게 안내해야 합니다.

## 사용자 계정 작업 (순서대로)

### 1. Cloudflare 가입·배포 (무료)
1. https://dash.cloudflare.com/sign-up 가입/로그인, 이메일 인증 완료
2. Workers & Pages → Create → **Connect GitHub** → 저장소 `ju78young/VacationManager` 선택
3. 설정값 그대로 입력:
   - 프로젝트 이름: `vacation-manager`
   - 루트 디렉터리(Root directory): `cloudflare`
   - 빌드 명령(Build command): 비워 둠
   - 배포 명령(Deploy command): `npx wrangler deploy`
4. Deploy 누르기. D1 데이터베이스는 첫 배포 때 자동 생성되고,
   표와 관리자 초기 계정(`admin`/`admin`)은 첫 접속 때 자동으로 만들어집니다.
   (`schema.sql`을 따로 실행할 필요 없음)
5. 배포가 끝나면 `https://vacation-manager.<계정>.workers.dev` 주소가 나옵니다.
   이 주소를 직원·담당자에게 알려주고 exe/APK에도 넣습니다.
6. 증빙 파일 첨부는 선택입니다. 쓰려면 R2에서 버킷 `vacation-manager-files`를 만들고
   `wrangler.toml`의 R2 두 줄 주석을 풀어 다시 배포하세요.
   (R2는 무료 구간이 있지만 활성화 시 카드 등록을 요구할 수 있습니다)

### 2. Firebase 푸쉬 (무료)
1. https://console.firebase.google.com 프로젝트 만들기 (이름 예: VacationManager)
2. Android 앱 추가: 패키지 `com.jang.vacationmanager` → `google-services.json` 내려받기
   (APK 빌드용, 공개 저장소에 올리지 않음)
3. 프로젝트 설정 → 서비스 계정 → 새 비공개 키 생성 → JSON 내려받기
4. Cloudflare Worker → Settings → Variables and Secrets에 비밀값 3개 등록:
   - `FCM_PROJECT_ID` = JSON의 project_id
   - `FCM_CLIENT_EMAIL` = JSON의 client_email
   - `FCM_PRIVATE_KEY` = JSON의 private_key 전체
   이 키는 비밀번호와 같습니다. 저장소·채팅에 올리지 마세요.
5. 담당자 폰 앱에서 admin 로그인 → [이 기기를 담당자 알림 기기로 등록] → [알림 시험]

### 3. 처음 사용
1. 관리자 로그인 `admin`/`admin` → 설정에서 비밀번호 변경
2. 직원 관리 → 엑셀 명부 가져오기 (한글 이름 아이디 자동 발급, 동명이인 이름1·이름2)
3. 직원에게 주소와 본인 아이디(한글 이름), 초기 비밀번호 1234 안내

## 파일

- `src/worker.js` — 서버 코드
- `public/index.html` — 폰·컴퓨터 공용 화면
- `schema.sql` — 데이터베이스 초기 구조
- `wrangler.toml` — 배포 설정

제작: Jang Juyoung
