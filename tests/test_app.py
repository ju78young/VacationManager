import os, sys, tempfile, unittest
os.environ["VACATION_DATA"] = tempfile.mkdtemp()
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import server
from datetime import date

class T(unittest.TestCase):
    def test_days(self):
        self.assertEqual(server.calc_days("반차", date(2026,12,21), date(2026,12,21)), 0.5)
        # 2026-12-21 월 ~ 25 금 = 5일, 주말 제외
        self.assertEqual(server.calc_days("연차", date(2026,12,21), date(2026,12,27)), 5.0)
        self.assertEqual(server.calc_days("기타", date(2026,12,21), date(2026,12,21), 2), 2.0)
    def test_validate(self):
        base = dict(dept="기술부", name="직원1", kind="연차", reason="휴식", start="2026-12-21", end="2026-12-22")
        self.assertIsNone(server.validate_request(base))
        self.assertIsNotNone(server.validate_request({**base, "kind": "반차"}))
        self.assertIsNotNone(server.validate_request({**base, "end": "2026-12-20"}))
        self.assertIsNotNone(server.validate_request({**base, "reason": ""}))
    def test_company_full_name(self):
        self.assertEqual(server.full_company("㈜우진"), "(주)우진디엠씨")
        self.assertEqual(server.full_company("㈜우진경기"), "(주)우진디엠씨 경기지점")
        self.assertEqual(server.full_company("㈜강동"), "(주)강동비엠씨")
        self.assertEqual(server.full_company("강동비엠씨"), "강동비엠씨")
        self.assertEqual(server.full_company("선우"), "선우종합관리")
        self.assertEqual(server.full_company("다른회사"), "다른회사")
    def test_pw(self):
        h = server.hash_pw("secret")
        self.assertTrue(server.check_pw("secret", h))
        self.assertFalse(server.check_pw("wrong", h))
    def test_pdf(self):
        r = dict(no="2026-0001", name="직원1", dept="기술부", position="부장", kind="연차", kind_etc="",
                 reason="가족 여행", start="2026-12-21", end="2026-12-22", days=2.0, evidence="",
                 attachment_name="", company="회사1", total=20, used=2, remain=18, created="2026-12-20T10:00:00",
                 status="승인완료", approve1="2026-12-20 10:00", approve2="2026-12-20 11:00")
        out = server.make_pdf(r)
        self.assertTrue(out.exists() and out.stat().st_size > 1000)
class T2(unittest.TestCase):
    def test_balance(self):
        server.DB["employees"] = [{"id":"e1","name":"직원1","total":20}]
        server.DB["requests"] = [
            {"employee_id":"e1","status":"승인완료","start":"2026-12-28","days":2.0},
            {"employee_id":"e1","status":"대기","start":"2026-12-24","days":2.0},
            {"employee_id":"e1","status":"승인완료","start":"2025-01-01","days":5.0}]
        self.assertEqual(server.leave_balance("e1","2026"), {"total":20.0,"used":2.0,"remain":18.0})
        self.assertIsNone(server.leave_balance("없음","2026"))

    def test_notify_to_approver_device(self):
        import queue as qmod
        server.DB["employees"]=[{"id":"e1","name":"직원1","total":20}]
        server.DB["settings"]["notify_employee_id"]="e1"
        server.DB["settings"]["notify_devices"]=[{"id":"dev1","label":"담당자 컴퓨터"}]
        target, other = qmod.Queue(), qmod.Queue()
        server.SUBSCRIBERS[:] = [{"q":target,"device":"dev1"},{"q":other,"device":"devX"}]
        r = server.notify({"type":"new_request","name":"직원2","kind":"연차"})
        self.assertEqual((r["target_name"],r["delivered"],r["fallback"]),("직원1",1,False))
        self.assertIn("직원1", target.get_nowait()); self.assertTrue(other.empty())
        # 담당자 기기 미접속이면 열린 관리자 화면으로 대체
        server.SUBSCRIBERS[:] = [{"q":other,"device":"devX"}]
        r = server.notify({"type":"new_request","name":"직원2","kind":"연차"})
        self.assertTrue(r["fallback"] and not other.empty())
        server.SUBSCRIBERS[:] = []

if __name__ == "__main__":
    unittest.main()

class T3(unittest.TestCase):
    def _xlsx(self):
        # 이름 없는 가짜 명부 (직원1/직원2) - 실제 명부는 테스트에도 넣지 않는다
        import io, zipfile
        def cell(ref, val):
            if isinstance(val, (int, float)):
                return f'<c r="{ref}"><v>{val}</v></c>'
            return f'<c r="{ref}" t="inlineStr"><is><t>{val}</t></is></c>'
        rows = [
            ["순번","지역","건물명/부서","사업장","직책/업무","근로자명","입사일","27년 총\n발생연차(일)","사용연차\n(일)","잔여연차\n(일)"],
            [1,"지역1","건물1","회사1","소장","직원1",44927,17,0,17],
            [2,"지역2","건물2","회사2","미화","직원2",45292,12.2,1,11.2],
            ["합 계","","","","","","",29.2,1,28.2],
        ]
        xml_rows = ""
        for ri, row in enumerate(rows, 1):
            cells = "".join(cell(f"{chr(64+ci)}{ri}", v) for ci, v in enumerate(row, 1))
            xml_rows += f'<row r="{ri}">{cells}</row>'
        sheet = ('<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
                 f'<sheetData>{xml_rows}</sheetData></worksheet>')
        wb = ('<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
              'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
              '<sheets><sheet name="명부" sheetId="1" r:id="rId1"/></sheets></workbook>')
        rels = ('<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                '<Relationship Id="rId1" Type="x" Target="worksheets/sheet1.xml"/></Relationships>')
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as z:
            z.writestr("xl/workbook.xml", wb)
            z.writestr("xl/_rels/workbook.xml.rels", rels)
            z.writestr("xl/worksheets/sheet1.xml", sheet)
        return buf.getvalue()

    def test_import_roster(self):
        server.DB["employees"] = []
        rows = server.parse_employee_xlsx(self._xlsx())
        self.assertEqual(len(rows), 2)  # 합계 행 제외
        self.assertEqual((rows[0]["company"], rows[0]["dept"], rows[0]["position"], rows[0]["total"], rows[0]["leave_year"]),
                         ("회사1", "건물1", "소장", 17.0, "2027"))
        r = server.import_employees(rows)
        self.assertEqual((r["created"], r["updated"], r["first_username"], r["last_username"]),
                         (2, 0, "직원1", "직원2"))
        e1 = server.DB["employees"][0]
        self.assertTrue(server.check_pw("1234", e1["pw_hash"]))  # 초기 비밀번호 1234
        self.assertTrue(e1["must_change_password"])
        # 직원이 비밀번호를 바꾼 뒤 같은 명부를 다시 가져와도 비밀번호·아이디 유지
        self.assertIsNone(server.change_employee_password(e1, "1234", "새비밀번호1"))
        self.assertFalse(e1["must_change_password"])
        self.assertIsNotNone(server.change_employee_password(e1, "새비밀번호1", "1234"))  # 초기 비밀번호로 되돌리면 거부
        r2 = server.import_employees(server.parse_employee_xlsx(self._xlsx()))
        self.assertEqual((r2["created"], r2["updated"]), (0, 2))
        self.assertEqual(len(server.DB["employees"]), 2)
        self.assertTrue(server.check_pw("새비밀번호1", e1["pw_hash"]))
        # 명부의 사용연차는 잔여 계산에 반영 (2027년)
        e2 = server.DB["employees"][1]
        server.DB["requests"] = []
        self.assertEqual(server.leave_balance(e2["id"], "2027"),
                         {"total": 12.2, "used": 1.0, "remain": 11.2})
