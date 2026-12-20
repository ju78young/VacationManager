#!/usr/bin/env python3
"""VacationManager — 연차 신청·결재 관리 (관리자 PC에서 실행, 사내망 직원 제출 + 관리자 푸쉬알림)"""
import base64, csv, hashlib, hmac, io, json, os, queue, re, secrets, socket, subprocess, sys, threading, time, urllib.request, webbrowser, zipfile
import xml.etree.ElementTree as ET
from datetime import date, datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse, parse_qs, unquote

VERSION = "1.0.0"
PORT = int(os.environ.get("VACATION_PORT", "8793"))
REPO = "ju78young/VacationManager"

def data_dir():
    if os.environ.get("VACATION_DATA"):
        p = Path(os.environ["VACATION_DATA"])
    elif sys.platform.startswith("win"):
        p = Path(os.environ.get("APPDATA", Path.home())) / "VacationManager"
    else:
        p = Path.home() / ".vacationmanager"
    p.mkdir(parents=True, exist_ok=True)
    (p / "attachments").mkdir(exist_ok=True)
    (p / "pdf").mkdir(exist_ok=True)
    return p

DATA = data_dir()
DB_FILE = DATA / "data.json"
LOCK = threading.RLock()
SUBSCRIBERS = []  # SSE 연결 [{q, device}] (담당자/관리자 화면)
TOKENS = set()    # 관리자 세션 토큰
EMP_TOKENS = {}   # 직원 토큰 -> 직원 id

def default_db():
    return {
        "settings": {"company": "", "approver1": "담당", "approver2": "팀장",
                     "admin_pw_hash": hash_pw("1234"), "sound": True,
                     "notify_employee_id": "", "notify_devices": []},  # 결재 담당자 + 알림 받을 기기
        "employees": [],   # {id,name,dept,position,total}
        "requests": [],    # 신청서
        "seq": 0,
    }

def hash_pw(pw):
    salt = secrets.token_hex(8)
    return salt + "$" + hashlib.sha256((salt + pw).encode()).hexdigest()

def check_pw(pw, stored):
    try:
        salt, h = stored.split("$", 1)
        return hmac.compare_digest(hashlib.sha256((salt + pw).encode()).hexdigest(), h)
    except Exception:
        return False

def load_db():
    if DB_FILE.exists():
        try:
            db = json.loads(DB_FILE.read_text(encoding="utf-8"))
            base = default_db()
            for k in base:
                db.setdefault(k, base[k])
            for k, v in base["settings"].items():
                db["settings"].setdefault(k, v)
            return db
        except Exception:
            pass
    return default_db()

DB = load_db()

def save_db():
    tmp = DB_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(DB, ensure_ascii=False, indent=1), encoding="utf-8")
    tmp.replace(DB_FILE)

def notify_target():
    """설정에서 지정한 결재 담당자와, 그 담당자가 등록한 알림 기기"""
    s = DB["settings"]
    emp = next((e for e in DB["employees"] if e["id"] == s.get("notify_employee_id")), None)
    return emp, [d for d in s.get("notify_devices", []) if d.get("id")]

def notify(event):
    """제출 즉시 결재 담당자 기기(컴퓨터/폰)로 푸쉬. 담당자 기기가 접속 안 돼 있으면
    열려 있는 관리자 화면 전체 + 서버 컴퓨터 윈도우 알림으로 대체해 놓치지 않게 한다."""
    emp, devices = notify_target()
    event = {**event, "target_name": emp["name"] if emp else ""}
    msg = json.dumps(event, ensure_ascii=False)
    target_ids = {d["id"] for d in devices}
    with LOCK:
        targets = [x for x in SUBSCRIBERS if x.get("device") in target_ids]
        fallback = not targets
        send_to = targets or list(SUBSCRIBERS)
        dead = []
        for x in send_to:
            try: x["q"].put_nowait(msg)
            except Exception: dead.append(x)
        for x in dead:
            if x in SUBSCRIBERS: SUBSCRIBERS.remove(x)
    result = {"target_name": event["target_name"], "devices": len(devices),
              "delivered": len(send_to), "fallback": fallback}
    if sys.platform.startswith("win"):
        threading.Thread(target=windows_toast, args=(event,), daemon=True).start()
    return result

def windows_toast(event):
    try:
        title = "연차 신청 접수"
        body = f"{event.get('name','')}님 {event.get('kind','')} 신청이 접수됐습니다."
        ps = (
            "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime] | Out-Null;"
            "$t=[Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02);"
            f"$x=$t.GetElementsByTagName('text');$x.Item(0).AppendChild($t.CreateTextNode('{title}'))|Out-Null;"
            f"$x.Item(1).AppendChild($t.CreateTextNode('{body}'))|Out-Null;"
            "$n=[Windows.UI.Notifications.ToastNotification]::new($t);"
            "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('VacationManager').Show($n)"
        )
        subprocess.run(["powershell", "-NoProfile", "-Command", ps], timeout=10,
                       creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except Exception:
        pass

def parse_date(s):
    return datetime.strptime(s, "%Y-%m-%d").date()

def calc_days(kind, start, end, manual=None):
    if kind == "반차":
        return 0.5
    if kind == "기타" and manual:
        return float(manual)
    d, n = start, 0
    while d <= end:
        if d.weekday() < 5:
            n += 1
        d += timedelta(days=1)
    return float(n)

def validate_request(b):
    for f, label in [("dept","소속"),("name","성명"),("kind","구분"),("reason","사유"),("start","시작일"),("end","종료일")]:
        if not str(b.get(f, "")).strip():
            return f"{label}을(를) 입력해 주세요."
    if b["kind"] not in ("반차", "연차", "기타"):
        return "구분이 올바르지 않습니다."
    if b["kind"] == "기타" and not str(b.get("kind_etc","")).strip():
        return "기타 내용을 입력해 주세요."
    try:
        s, e = parse_date(b["start"]), parse_date(b["end"])
    except Exception:
        return "날짜 형식이 올바르지 않습니다."
    if e < s:
        return "종료일이 시작일보다 빠릅니다."
    if b["kind"] == "반차" and s != e:
        return "반차는 하루만 선택할 수 있습니다."
    return None


# ---------- 직원 명부 엑셀(.xlsx) 가져오기 ----------
# 실제 명부는 공개 저장소에 넣지 않는다. 관리자가 자기 컴퓨터에서 엑셀 파일을 골라
# 가져오면 이 컴퓨터의 로컬 데이터(data.json)에만 등록된다. 외부 라이브러리 없이
# 표준 zip/XML 파싱으로 읽어 exe에 그대로 들어간다.
def _xlsx_rows(raw):
    """xlsx 바이트 -> 시트별 행 목록 [{열번호(1부터): 값}]"""
    ns = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main",
          "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships"}
    with zipfile.ZipFile(io.BytesIO(raw)) as z:
        names = set(z.namelist())
        shared = []
        if "xl/sharedStrings.xml" in names:
            root = ET.fromstring(z.read("xl/sharedStrings.xml"))
            for si in root.findall("m:si", ns):
                shared.append("".join(t.text or "" for t in si.iter("{%s}t" % ns["m"])))
        wb = ET.fromstring(z.read("xl/workbook.xml"))
        rels = {}
        if "xl/_rels/workbook.xml.rels" in names:
            rr = ET.fromstring(z.read("xl/_rels/workbook.xml.rels"))
            for rel in rr:
                rels[rel.get("Id")] = rel.get("Target", "")
        sheets = []
        for sh in wb.iter("{%s}sheet" % ns["m"]):
            target = rels.get(sh.get("{%s}id" % ns["r"]), "")
            path = target.lstrip("/")
            if not path.startswith("xl/"):
                path = "xl/" + path
            if path not in names:
                continue
            root = ET.fromstring(z.read(path))
            rows = []
            for row in root.iter("{%s}row" % ns["m"]):
                cells = {}
                for c in row.findall("m:c", ns):
                    ref = c.get("r", "")
                    col = 0
                    for ch in ref:
                        if ch.isalpha():
                            col = col * 26 + (ord(ch.upper()) - 64)
                        else:
                            break
                    if not col:
                        col = len(cells) + 1
                    t = c.get("t", "")
                    v = c.find("m:v", ns)
                    if t == "inlineStr":
                        val = "".join(x.text or "" for x in c.iter("{%s}t" % ns["m"]))
                    elif v is None or v.text is None:
                        val = ""
                    elif t == "s":
                        val = shared[int(v.text)] if int(v.text) < len(shared) else ""
                    elif t in ("str", "e"):
                        val = v.text
                    else:
                        try:
                            num = float(v.text)
                            val = int(num) if num == int(num) else num
                        except ValueError:
                            val = v.text
                    cells[col] = val
                if cells:
                    rows.append(cells)
            sheets.append(rows)
        return sheets

def _norm_header(v):
    return re.sub(r"[\s\n\r/()·_-]+", "", str(v or "")).lower()

def _num(v, default=0.0):
    if isinstance(v, (int, float)):
        return float(v)
    m = re.search(r"-?\d+(?:\.\d+)?", str(v or ""))
    return float(m.group()) if m else default

def _excel_date(v):
    if isinstance(v, (int, float)) and v > 20000:
        return (date(1899, 12, 30) + timedelta(days=int(v))).isoformat()
    txt = str(v or "").strip()
    m = re.match(r"(\d{4})[-./](\d{1,2})[-./](\d{1,2})", txt)
    if m:
        return f"{m.group(1)}-{int(m.group(2)):02d}-{int(m.group(3)):02d}"
    return txt


# 회사명 풀네임 매핑: 엑셀 짧은 표기 -> 신청서에 표시할 풀네임
# 강동비엠씨는 (주) 붙은 표기와 안 붙은 표기를 목록대로 구분해 유지
_COMPANY_FULL = {
    "(주)우진": "(주)우진디엠씨", "우진": "(주)우진디엠씨",
    "(주)우진디엠씨": "(주)우진디엠씨", "우진디엠씨": "(주)우진디엠씨",
    "(주)우진경기": "(주)우진디엠씨 경기지점", "우진경기": "(주)우진디엠씨 경기지점",
    "(주)우진디엠씨경기지점": "(주)우진디엠씨 경기지점", "우진디엠씨경기지점": "(주)우진디엠씨 경기지점",
    "(주)강동": "(주)강동비엠씨", "(주)강동비엠씨": "(주)강동비엠씨",
    "강동": "강동비엠씨", "강동비엠씨": "강동비엠씨",
    "선우": "선우종합관리", "선우종합관리": "선우종합관리",
}

def full_company(v):
    raw = str(v or "").strip()
    k = "".join(raw.split()).replace("㈜", "(주)")
    return _COMPANY_FULL.get(k, raw)

def parse_employee_xlsx(raw):
    """명부 엑셀 -> 직원 dict 목록. 열 이름으로 매핑하므로 열 순서가 달라도 된다.
    사업장->회사명, 건물명/부서->부서, 직책/업무->직책, 총 발생연차->총 연차."""
    aliases = {
        "name": ["근로자명", "성명", "직원명", "이름"],
        "company": ["사업장", "회사명", "회사"],
        "dept": ["건물명부서", "부서", "소속", "건물명"],
        "position": ["직책업무", "직책", "직위", "업무"],
        "region": ["지역"],
        "hire_date": ["입사일", "입사"],
        "worker_type": ["근로자구분", "구분"],
    }
    for rows in _xlsx_rows(raw):
        for hi, header in enumerate(rows):
            colmap, leave_year = {}, ""
            for col, val in header.items():
                h = _norm_header(val)
                for field, names in aliases.items():
                    if field not in colmap and h in names:
                        colmap[field] = col
                if "총" in h and "연차" in h and "total" not in colmap:
                    colmap["total"] = col
                    m = re.search(r"(\d{2,4})년", str(val))
                    if m:
                        y = int(m.group(1))
                        leave_year = str(y + 2000 if y < 100 else y)
                elif h in ("총연차", "연차일수", "올해총연차일수") and "total" not in colmap:
                    colmap["total"] = col
                if "사용연차" in h and "initial_used" not in colmap:
                    colmap["initial_used"] = col
            if "name" not in colmap or "total" not in colmap:
                continue
            out = []
            for row in rows[hi + 1:]:
                name = str(row.get(colmap["name"], "") or "").strip()
                if not name or _norm_header(name).startswith("합계"):
                    continue
                emp = {f: str(row.get(c, "") or "").strip()
                       for f, c in colmap.items() if f not in ("total", "initial_used", "hire_date")}
                emp["name"] = name
                emp["hire_date"] = _excel_date(row.get(colmap.get("hire_date", 0), ""))
                emp["total"] = _num(row.get(colmap["total"]))
                emp["initial_used"] = _num(row.get(colmap.get("initial_used", 0)))
                emp["leave_year"] = leave_year
                out.append(emp)
            if out:
                return out
    raise ValueError("직원 명부 형식을 찾지 못했습니다. 성명(근로자명)과 총 연차 열이 있는 엑셀인지 확인해 주세요.")

INITIAL_PW = "1234"

def _norm_name(v):
    return "".join(str(v or "").split())

def _is_name_id(user, name):
    u, n = _norm_name(user), _norm_name(name)
    return u == n or (u.startswith(n) and u[len(n):].isdigit())

def _make_name_id(name, taken, force_suffix=False):
    base = _norm_name(name) or "직원"
    if not force_suffix and base != "admin" and base not in taken:
        return base
    i = 1
    while f"{base}{i}" in taken:
        i += 1
    return f"{base}{i}"

def import_employees(rows):
    """명부를 로컬 DB에 등록. 아이디는 한글 이름 그대로(동명이인은 이름1, 이름2),
    초기 비밀번호는 전부 1234(직원이 로그인 후 직접 변경).
    다시 가져오면 같은 직원은 정보만 갱신하고 바꾼 비밀번호는 그대로 둔다."""
    created = updated = 0
    usernames = []
    used_names = {e.get("username") for e in DB["employees"]}
    def key(e):
        return "|".join(str(e.get(f, "")).strip().lower()
                        for f in ("name", "company", "dept", "position", "hire_date"))
    by_key = {}
    for e in DB["employees"]:
        by_key.setdefault(e.get("import_key") or key(e), e)
    from collections import Counter
    name_counts = Counter(_norm_name(r.get("name")) for r in rows)
    for row in rows:
        k = key(row)
        old = by_key.get(k)
        fields = {f: row.get(f, "") for f in
                  ("name", "company", "dept", "position", "region", "hire_date", "worker_type", "leave_year")}
        fields["company"] = full_company(fields.get("company"))
        fields.update({"total": float(row.get("total") or 0),
                       "initial_used": float(row.get("initial_used") or 0),
                       "import_key": k})
        if old:
            # 예전 user01식 아이디는 한글 이름 아이디로 바꾼다
            if not _is_name_id(old.get("username", ""), row.get("name", "")):
                used_names.discard(old.get("username"))
                uname = _make_name_id(row.get("name", ""), used_names,
                                      name_counts[_norm_name(row.get("name"))] > 1)
                used_names.add(uname)
                old["username"] = uname
                if old.get("must_change_password"):
                    old["pw_hash"] = hash_pw(INITIAL_PW)
            old.update(fields)
            usernames.append(old.get("username", ""))
            updated += 1
        else:
            uname = _make_name_id(row.get("name", ""), used_names,
                                  name_counts[_norm_name(row.get("name"))] > 1)
            used_names.add(uname)
            e = {"id": secrets.token_hex(6), "username": uname,
                 "pw_hash": hash_pw(INITIAL_PW), "must_change_password": True, **fields}
            DB["employees"].append(e)
            by_key[k] = e
            usernames.append(uname)
            created += 1
    return {"created": created, "updated": updated, "total": len(rows),
            "first_username": usernames[0] if usernames else "",
            "last_username": usernames[-1] if usernames else ""}

def change_employee_password(emp, current, new):
    if not check_pw(str(current or ""), emp.get("pw_hash", "")):
        return "지금 비밀번호가 틀렸습니다."
    new = str(new or "")
    if len(new) < 4:
        return "새 비밀번호는 4자 이상으로 해 주세요."
    if new == emp.get("username") or new == INITIAL_PW:
        return "초기 비밀번호(1234)와 다른 비밀번호로 해 주세요."
    emp["pw_hash"] = hash_pw(new)
    emp["must_change_password"] = False
    return None


def font_path():
    base = Path(getattr(sys, "_MEIPASS", Path(__file__).parent))
    for c in [base/"font"/"NotoSansKR.ttf", Path(r"C:\Windows\Fonts\malgun.ttf"),
              Path("/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc")]:
        if c.exists(): return str(c)
    return None

def fmt_days(v):
    v = float(v or 0)
    return str(int(v)) if v == int(v) else f"{v:.1f}"

def leave_balance(employee_id, year):
    """직원 총 연차(사전 입력)·사용(승인완료)·남은 일수"""
    emp = next((e for e in DB["employees"] if e["id"] == employee_id), None)
    if not emp:
        return None
    total = float(emp.get("total") or 0)
    used = sum(r["days"] for r in DB["requests"]
               if r.get("employee_id") == employee_id and r["status"] == "승인완료"
               and str(r.get("start", "")).startswith(str(year)))
    # 엑셀 명부에서 가져온 "이미 사용한 연차" (해당 연도에만 반영)
    if not emp.get("leave_year") or str(emp.get("leave_year")) == str(year):
        used += float(emp.get("initial_used") or 0)
    return {"total": total, "used": round(used, 1), "remain": round(total - used, 1)}

def make_pdf(r):
    """신청서 PDF를 관리자 컴퓨터 DATA/pdf/ 에 저장 (결재 상태·연차 현황 반영)"""
    from fpdf import FPDF
    fp = font_path()
    pdf = FPDF(unit="mm", format="A4"); pdf.set_auto_page_break(False); pdf.add_page()
    if fp: pdf.add_font("kr", "", fp)
    fam = "kr" if fp else "helvetica"
    def T(x, y, txt, size=11, align="L", w=0, h=7):
        pdf.set_font(fam, "", size); pdf.set_xy(x, y); pdf.cell(w, h, str(txt), align=align)
    def TB(x, y, txt, size, w):
        # 굵은 글씨 흉내: 같은 글자를 살짝 겹쳐 그림 (제목·회사명)
        T(x, y, txt, size, "C", w); T(x + 0.28, y, txt, size, "C", w)
    def shade(x, y, w, h):
        pdf.set_fill_color(238, 241, 248); pdf.set_line_width(0.2)
        pdf.rect(x, y, w, h, style="DF")
    def outer(x, y, w, h):
        pdf.set_line_width(0.45); pdf.rect(x, y, w, h); pdf.set_line_width(0.2)
    s = DB["settings"]
    bal = leave_balance(r.get("employee_id"), str(r.get("start", ""))[:4])
    if bal is None and r.get("total") is not None:
        bal = {"total": float(r["total"]), "used": float(r.get("used") or 0),
               "remain": float(r.get("remain", float(r["total"]) - float(r.get("used") or 0)))}
    # 제목 중앙 정렬, 결재 2칸은 오른쪽 위
    TB(20, 15, "연 차 계", 27, 170)
    for i, (label, when) in enumerate([(s["approver1"], r.get("approve1", "")), (s["approver2"], r.get("approve2", ""))]):
        x = 140 + i * 25
        shade(x, 13, 25, 8); pdf.rect(x, 21, 25, 19); T(x, 13.5, label, 11, "C", 25)
        if when: T(x, 25, "승인", 13, "C", 25); T(x, 32.5, when[:10], 8, "C", 25)
        if r["status"] == "반려" and i == 0: T(x, 25, "반려", 13, "C", 25)
    outer(140, 13, 50, 27)
    # 소속/직위/성명/연차 현황 (값은 칸 가운데 정렬)
    for (x, y, w, h) in [(20,46,30,11),(105,46,25,11),(20,57,30,11),(20,68,30,11)]:
        shade(x, y, w, h)
    pdf.line(20, 57, 190, 57); pdf.line(20, 68, 190, 68)
    pdf.line(50, 46, 50, 79); pdf.line(105, 46, 105, 57); pdf.line(130, 46, 130, 57)
    outer(20, 46, 170, 33)
    T(20, 48, "소 속", 11, "C", 30); T(50, 48, r["dept"], 11, "C", 55)
    T(105, 48, "직 위", 11, "C", 25); T(130, 48, r["position"], 11, "C", 60)
    T(20, 59, "성 명", 11, "C", 30); T(50, 59, r["name"], 11, "C", 140)
    T(20, 70, "연차현황", 11, "C", 30)
    T(50, 70, (f"총 {fmt_days(bal['total'])}일  ·  사용 {fmt_days(bal['used'])}일  ·  남은 {fmt_days(bal['remain'])}일"
               "   (승인완료 기준)") if bal else "-", 11, "C", 140)
    T(20, 83, "상기 본인은 아래와 같은 사유로 인하여 연차계를 제출하오니 재가하여 주시기 바랍니다.", 10.5, "C", 170)
    T(20, 93, "- 아 래 -", 11, "C", 170)
    # 구분/사유/기간/증빙서류
    for (y, h) in [(101,12),(113,62),(175,12),(187,16)]:
        shade(20, y, 30, h)
    pdf.line(20, 113, 190, 113); pdf.line(20, 175, 190, 175); pdf.line(20, 187, 190, 187)
    pdf.line(50, 101, 50, 203)
    outer(20, 101, 170, 102)
    T(20, 103.5, "구 분", 11, "C", 30)
    marks = "    ".join(("■" if r["kind"] == k else "□") + " " + label
                         for k, label in [("반차","반차(0.5일)"),("연차","연차(1일)"),("기타","기타")])
    if r["kind"] == "기타" and r.get("kind_etc"):
        marks += f" ({r['kind_etc']})"
    T(50, 103.5, marks + f"    [{fmt_days(r['days'])}일]", 11, "C", 140)
    T(20, 140, "사 유", 11, "C", 30)
    pdf.set_font(fam, "", 11); pdf.set_xy(55, 117); pdf.multi_cell(130, 7, r["reason"])
    T(20, 177.5, "기 간", 11, "C", 30)
    T(50, 177.5, f"{r['start']}  ~  {r['end']}    ({fmt_days(r['days'])}일)", 11, "C", 140)
    T(20, 191.5, "증빙서류", 11, "C", 30)
    ev = r.get("evidence", "") + (f"  [첨부: {r['attachment_name']}]" if r.get("attachment_name") else "")
    pdf.set_font(fam, "", 11); pdf.set_xy(55, 189.5); pdf.multi_cell(130, 7, ev, align="C")
    # 날짜·성명·회사명: 표 바로 아래로 붙여 밑 여백을 줄임
    d = r["created"][:10].split("-")
    T(20, 214, f"{d[0]} 년  {int(d[1])} 월  {int(d[2])} 일", 12.5, "C", 170)
    T(100, 230, f"성 명 :   {r['name']}   (인)", 12, "R", 90)
    pdf.set_font(fam, "", 12)
    nw = pdf.get_string_width(r["name"]) + 4
    pdf.line(178 - nw, 237.2, 178, 237.2)
    TB(20, 248, full_company(r.get("company") or s["company"]), 17, 170)
    pdf.set_text_color(90, 90, 90)
    T(20, 266, f"접수번호 {r['no']} · 상태 {r['status']}", 8, "C", 170)
    pdf.set_text_color(0, 0, 0)
    out = DATA / "pdf" / f"{r['no']}_{r['name']}.pdf"
    pdf.output(str(out))
    return out

def public_req(r):
    return {k: v for k, v in r.items() if k != "attachment_data"}

def lan_ips():
    ips = []
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = info[4][0]
            if not ip.startswith("127.") and ip not in ips:
                ips.append(ip)
    except Exception:
        pass
    return ips

def static_path():
    base = Path(getattr(sys, "_MEIPASS", Path(__file__).parent))
    return base / "static" / "index.html"

def emp_public(e):
    return {k: v for k, v in e.items() if k != "pw_hash"}

def emp_of(handler):
    eid = EMP_TOKENS.get(handler.headers.get("X-Employee-Token", ""))
    return next((x for x in DB["employees"] if x["id"] == eid), None) if eid else None

class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def send_json(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers(); self.wfile.write(body)
    def body_json(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n > 30 * 1024 * 1024:
            raise ValueError("파일이 너무 큽니다 (30MB 이하)")
        return json.loads(self.rfile.read(n) or b"{}")
    def is_admin(self):
        return self.headers.get("X-Admin-Token", "") in TOKENS

    def do_GET(self):
        u = urlparse(self.path); path = unquote(u.path)
        if path in ("/", "/index.html"):
            f = static_path()
            if not f.exists():
                return self.send_json({"error": "화면 파일 없음"}, 500)
            body = f.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers(); self.wfile.write(body); return
        if path == "/api/health":
            return self.send_json({"ok": True, "version": VERSION})
        if path == "/api/info":
            s = DB["settings"]
            return self.send_json({"version": VERSION, "company": s["company"],
                "approver1": s["approver1"], "approver2": s["approver2"],
                "addresses": [f"http://{ip}:{PORT}" for ip in lan_ips()],
                "pending": sum(1 for r in DB["requests"] if r["status"] in ("대기", "담당승인"))})
        if path == "/api/events":  # 관리자 푸쉬 (SSE)
            if not self.is_admin() and parse_qs(u.query).get("token", [""])[0] not in TOKENS:
                return self.send_json({"error": "관리자 로그인 필요"}, 401)
            q = queue.Queue()
            sub = {"q": q, "device": parse_qs(u.query).get("device", [""])[0]}
            with LOCK: SUBSCRIBERS.append(sub)
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            try:
                self.wfile.write(b"data: {\"type\":\"connected\"}\n\n"); self.wfile.flush()
                while True:
                    try: msg = q.get(timeout=20)
                    except queue.Empty: msg = '{"type":"ping"}'
                    self.wfile.write(f"data: {msg}\n\n".encode()); self.wfile.flush()
            except Exception:
                pass
            finally:
                with LOCK:
                    if sub in SUBSCRIBERS: SUBSCRIBERS.remove(sub)
            return
        if path == "/api/admin/notify-status":
            if not self.is_admin(): return self.send_json({"error": "관리자 로그인 필요"}, 401)
            emp, devices = notify_target()
            connected = {x.get("device") for x in SUBSCRIBERS}
            return self.send_json({
                "employee_id": emp["id"] if emp else "", "employee_name": emp["name"] if emp else "",
                "devices": [{**d, "connected": d["id"] in connected} for d in devices],
                "connected": sum(1 for d in devices if d["id"] in connected)})
        if path == "/api/requests":
            if not self.is_admin(): return self.send_json({"error": "관리자 로그인 필요"}, 401)
            return self.send_json({"requests": [public_req(r) for r in reversed(DB["requests"])]})
        if path == "/api/employees":
            if not self.is_admin(): return self.send_json({"error": "관리자 로그인 필요"}, 401)
            year = str(date.today().year)
            out = []
            for e in DB["employees"]:
                bal = leave_balance(e["id"], year)
                out.append({**emp_public(e), "used": bal["used"], "remain": bal["remain"]})
            return self.send_json({"employees": out})
        if path == "/api/export.csv":
            if not self.is_admin(): return self.send_json({"error": "관리자 로그인 필요"}, 401)
            buf = io.StringIO(); w = csv.writer(buf)
            w.writerow(["접수번호","신청일","회사명","소속","직위","성명","구분","기타내용","사유","시작일","종료일","일수","증빙서류","상태","담당승인","팀장승인","반려사유"])
            for r in DB["requests"]:
                w.writerow([r["no"],r["created"][:10],r.get("company",""),r["dept"],r["position"],r["name"],r["kind"],r.get("kind_etc",""),
                            r["reason"],r["start"],r["end"],r["days"],r.get("evidence",""),r["status"],
                            r.get("approve1",""),r.get("approve2",""),r.get("reject_reason","")])
            body = ("﻿" + buf.getvalue()).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/csv; charset=utf-8")
            self.send_header("Content-Disposition", "attachment; filename=vacation.csv")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers(); self.wfile.write(body); return
        if path.startswith("/api/pdf/"):
            if not self.is_admin(): return self.send_json({"error": "관리자 로그인 필요"}, 401)
            rid = path.rsplit("/",1)[1]
            r = next((x for x in DB["requests"] if x["id"]==rid), None)
            if not r: return self.send_json({"error": "신청서 없음"},404)
            try: f = make_pdf(r)
            except Exception as e: return self.send_json({"error": f"PDF 생성 실패: {e}"},500)
            body=f.read_bytes(); self.send_response(200)
            self.send_header("Content-Type","application/pdf")
            self.send_header("Content-Disposition", f"inline; filename*=UTF-8''{r['no']}.pdf")
            self.send_header("Content-Length",str(len(body))); self.end_headers(); self.wfile.write(body); return
        if path.startswith("/api/attachment/"):
            if not self.is_admin(): return self.send_json({"error": "관리자 로그인 필요"}, 401)
            rid = path.rsplit("/", 1)[1]
            r = next((x for x in DB["requests"] if x["id"] == rid), None)
            if not r or not r.get("attachment_file"):
                return self.send_json({"error": "첨부 없음"}, 404)
            f = DATA / "attachments" / r["attachment_file"]
            if not f.exists(): return self.send_json({"error": "파일 없음"}, 404)
            body = f.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Disposition", f"attachment; filename*=UTF-8''{r.get('attachment_name','file')}")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers(); self.wfile.write(body); return
        if path == "/api/update-check":
            try:
                req = urllib.request.Request(f"https://api.github.com/repos/{REPO}/releases/latest",
                                             headers={"User-Agent": "VacationManager"})
                d = json.loads(urllib.request.urlopen(req, timeout=8).read())
                latest = d.get("tag_name", "").lstrip("v")
                return self.send_json({"current": VERSION, "latest": latest,
                                       "url": d.get("html_url", ""), "update": latest != VERSION and bool(latest)})
            except Exception as e:
                return self.send_json({"current": VERSION, "error": str(e)})
        return self.send_json({"error": "not found"}, 404)

    def do_POST(self):
        path = urlparse(self.path).path
        try:
            b = self.body_json() if path != "/api/exit" else {}
        except Exception as e:
            return self.send_json({"error": str(e)}, 400)
        if path == "/api/submit":
            emp = emp_of(self)
            if not emp: return self.send_json({"error": "직원 로그인 후 제출해 주세요."}, 401)
            b = {**b, "dept": emp.get("dept",""), "position": emp.get("position",""), "name": emp["name"]}
            err = validate_request(b)
            if err: return self.send_json({"error": err}, 400)
            with LOCK:
                DB["seq"] += 1
                rid = secrets.token_hex(6)
                att_file = att_name = ""
                if b.get("attachment_data") and b.get("attachment_name"):
                    att_name = Path(b["attachment_name"]).name
                    att_file = rid + "_" + att_name
                    raw = base64.b64decode(b["attachment_data"].split(",", 1)[-1])
                    (DATA / "attachments" / att_file).write_bytes(raw)
                r = {"id": rid, "no": f"{date.today().year}-{DB['seq']:04d}",
                     "created": datetime.now().isoformat(timespec="seconds"),
                     "company": full_company(emp.get("company","") or DB["settings"]["company"]), "employee_id": emp["id"], "username": emp.get("username",""),
                     "dept": b["dept"].strip(), "position": str(b.get("position","")).strip(),
                     "name": b["name"].strip(), "kind": b["kind"], "kind_etc": str(b.get("kind_etc","")).strip(),
                     "reason": b["reason"].strip(), "start": b["start"], "end": b["end"],
                     "days": calc_days(b["kind"], parse_date(b["start"]), parse_date(b["end"]), b.get("days")),
                     "evidence": str(b.get("evidence","")).strip(),
                     "attachment_name": att_name, "attachment_file": att_file,
                     "status": "대기", "approve1": "", "approve2": "", "reject_reason": ""}
                DB["requests"].append(r); save_db()
                try: make_pdf(r)
                except Exception as e: print("PDF 생성 실패:", e)
            notify({"type": "new_request", "no": r["no"], "name": r["name"], "kind": r["kind"],
                    "start": r["start"], "end": r["end"], "days": r["days"]})
            return self.send_json({"ok": True, "no": r["no"], "days": r["days"]})
        if path == "/api/lookup":
            r = next((x for x in DB["requests"] if x["no"] == str(b.get("no","")).strip()
                      and x["name"] == str(b.get("name","")).strip()), None)
            if not r: return self.send_json({"error": "접수번호와 성명이 맞는 신청서가 없습니다."}, 404)
            return self.send_json({"request": public_req(r)})
        if path == "/api/employee/login":
            e = next((x for x in DB["employees"] if x.get("username") == str(b.get("username","")).strip()), None)
            if e and e.get("pw_hash") and check_pw(str(b.get("password","")), e["pw_hash"]):
                tok = secrets.token_hex(16); EMP_TOKENS[tok] = e["id"]
                return self.send_json({"ok": True, "token": tok, "employee": emp_public(e)})
            return self.send_json({"error": "아이디 또는 비밀번호가 틀렸습니다."}, 401)
        if path == "/api/employee/my":
            emp = emp_of(self)
            if not emp: return self.send_json({"error": "직원 로그인 필요"}, 401)
            mine = [public_req(r) for r in reversed(DB["requests"]) if r.get("employee_id") == emp["id"]]
            bal = leave_balance(emp["id"], str(date.today().year))
            return self.send_json({"employee": emp_public(emp), "requests": mine,
                                   "total": bal["total"], "used": bal["used"], "remain": bal["remain"]})
        if path == "/api/employee/change-password":
            emp = emp_of(self)
            if not emp: return self.send_json({"error": "직원 로그인 필요"}, 401)
            with LOCK:
                err = change_employee_password(emp, b.get("current_password"), b.get("new_password"))
                if err: return self.send_json({"error": err}, 400)
                save_db()
            return self.send_json({"ok": True})
        if path == "/api/admin/login":
            if check_pw(str(b.get("password","")), DB["settings"]["admin_pw_hash"]):
                tok = secrets.token_hex(16); TOKENS.add(tok)
                return self.send_json({"ok": True, "token": tok})
            return self.send_json({"error": "비밀번호가 틀렸습니다."}, 401)
        if not self.is_admin():
            return self.send_json({"error": "관리자 로그인 필요"}, 401)
        if path == "/api/admin/decide":
            with LOCK:
                r = next((x for x in DB["requests"] if x["id"] == b.get("id")), None)
                if not r: return self.send_json({"error": "신청서 없음"}, 404)
                act = b.get("action"); now = datetime.now().strftime("%Y-%m-%d %H:%M")
                if act == "approve1" and r["status"] == "대기":
                    r["status"] = "담당승인"; r["approve1"] = now
                elif act == "approve2" and r["status"] == "담당승인":
                    r["status"] = "승인완료"; r["approve2"] = now
                elif act == "reject" and r["status"] in ("대기", "담당승인"):
                    r["status"] = "반려"; r["reject_reason"] = str(b.get("reason","")).strip()
                elif act == "delete":
                    DB["requests"].remove(r)
                else:
                    return self.send_json({"error": "지금 상태에서는 할 수 없는 처리입니다."}, 400)
                save_db()
                if act != "delete":
                    try: make_pdf(r)
                    except Exception as e: print("PDF 생성 실패:", e)
            return self.send_json({"ok": True, "request": public_req(r) if act != "delete" else None})
        if path == "/api/admin/employee":
            with LOCK:
                if b.get("action") == "delete":
                    DB["employees"] = [e for e in DB["employees"] if e["id"] != b.get("id")]
                else:
                    if not str(b.get("name","")).strip():
                        return self.send_json({"error": "성명을 입력해 주세요."}, 400)
                    uname = "".join(str(b.get("username","")).split())
                    if not uname:
                        taken = {x.get("username") for x in DB["employees"] if x["id"] != b.get("id")}
                        uname = _make_name_id(b["name"], taken)
                    if any(x.get("username")==uname and x["id"]!=b.get("id") for x in DB["employees"]):
                        return self.send_json({"error": "이미 쓰는 아이디입니다."}, 400)
                    old = next((x for x in DB["employees"] if x["id"]==b.get("id")), {})
                    if not old and not b.get("password"):
                        b = {**b, "password": INITIAL_PW}
                    e = {**old, "id": b.get("id") or secrets.token_hex(6), "name": b["name"].strip(), "username": uname,
                         "company": full_company(b.get("company","")),
                         "dept": str(b.get("dept","")).strip(), "position": str(b.get("position","")).strip(),
                         "total": float(b.get("total") or 0),
                         "initial_used": float(b.get("initial_used") or 0) if b.get("initial_used") not in (None, "") else float(old.get("initial_used") or 0),
                         "pw_hash": hash_pw(b["password"]) if b.get("password") else old.get("pw_hash",""),
                         "must_change_password": True if b.get("password") else bool(old.get("must_change_password"))}
                    DB["employees"] = [x for x in DB["employees"] if x["id"] != e["id"]] + [e]
                save_db()
            return self.send_json({"ok": True})
        if path == "/api/admin/import-employees":
            raw_b64 = str(b.get("data", "")).split(",", 1)[-1]
            try:
                raw = base64.b64decode(raw_b64, validate=True)
                rows = parse_employee_xlsx(raw)
            except Exception as e:
                return self.send_json({"error": f"엑셀을 읽지 못했습니다: {e}"}, 400)
            with LOCK:
                result = import_employees(rows)
                save_db()
            return self.send_json({"ok": True, **result})
        if path == "/api/admin/settings":
            with LOCK:
                s = DB["settings"]
                for k in ("company", "approver1", "approver2", "notify_employee_id"):
                    if b.get(k) is not None: s[k] = str(b[k]).strip()
                if b.get("sound") is not None: s["sound"] = bool(b["sound"])
                if b.get("new_password"):
                    if len(b["new_password"]) < 4:
                        return self.send_json({"error": "비밀번호는 4자 이상으로 해 주세요."}, 400)
                    s["admin_pw_hash"] = hash_pw(b["new_password"])
                save_db()
            return self.send_json({"ok": True})
        if path == "/api/admin/notify-device":
            with LOCK:
                s = DB["settings"]; devs = s.setdefault("notify_devices", [])
                if b.get("action") == "unregister":
                    s["notify_devices"] = [d for d in devs if d["id"] != b.get("device")]
                else:
                    dev = str(b.get("device", "")).strip()
                    if not dev: return self.send_json({"error": "기기 정보가 없습니다."}, 400)
                    label = str(b.get("label", "담당자 기기")).strip()[:30] or "담당자 기기"
                    s["notify_devices"] = [d for d in devs if d["id"] != dev] + [{"id": dev, "label": label}]
                save_db()
            return self.send_json({"ok": True, "devices": len(s["notify_devices"])})
        if path == "/api/admin/test-notify":
            return self.send_json({"ok": True, **notify({"type": "test", "name": "시험", "kind": "연차"})})
        if path == "/api/exit":
            self.send_json({"ok": True})
            threading.Thread(target=lambda: (time.sleep(0.3), os._exit(0)), daemon=True).start()
            return
        return self.send_json({"error": "not found"}, 404)

def open_window(url):
    if sys.platform.startswith("win"):
        for exe in (r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
                    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
                    r"C:\Program Files\Google\Chrome\Application\chrome.exe"):
            if Path(exe).exists():
                subprocess.Popen([exe, f"--app={url}", "--window-size=1280,900"])
                return
    webbrowser.open(url)

def main():
    # 이미 실행 중이면 창만 다시 연다 (중복 실행 방지)
    try:
        urllib.request.urlopen(f"http://127.0.0.1:{PORT}/api/health", timeout=2)
        open_window(f"http://127.0.0.1:{PORT}")
        return
    except Exception:
        pass
    save_db()
    srv = ThreadingHTTPServer(("0.0.0.0", PORT), H)
    print(f"VacationManager v{VERSION}  http://127.0.0.1:{PORT}")
    for ip in lan_ips():
        print(f"직원 제출 주소: http://{ip}:{PORT}")
    if "--no-window" not in sys.argv:
        threading.Timer(0.6, open_window, args=(f"http://127.0.0.1:{PORT}",)).start()
    srv.serve_forever()

if __name__ == "__main__":
    main()
