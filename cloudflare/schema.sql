CREATE TABLE IF NOT EXISTS employees (
  id TEXT PRIMARY KEY, user TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
  company TEXT DEFAULT '', dept TEXT DEFAULT '', pos TEXT DEFAULT '',
  total REAL DEFAULT 0, used_base REAL DEFAULT 0,
  pw_hash TEXT NOT NULL, salt TEXT NOT NULL,
  must_change INTEGER DEFAULT 1, active INTEGER DEFAULT 1, is_admin INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS requests (
  id TEXT PRIMARY KEY, emp_id TEXT, user TEXT, name TEXT, company TEXT,
  dept TEXT, pos TEXT, kind TEXT, etc TEXT, start TEXT, end TEXT,
  days REAL, reason TEXT, evidence TEXT, status TEXT DEFAULT '대기',
  reject_reason TEXT DEFAULT '', created_at TEXT, decided_at TEXT DEFAULT '',
  attachment_key TEXT DEFAULT '', attachment_name TEXT DEFAULT ''
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS devices (
  token TEXT PRIMARY KEY, platform TEXT DEFAULT '', user TEXT, updated_at TEXT
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY, user TEXT, role TEXT, expires TEXT
);
-- 관리자 초기 로그인 admin / admin (로그인 후 꼭 변경)
INSERT OR IGNORE INTO settings(key,value) VALUES
  ('adminSalt','7fc3f4845cde8adcc588a04921a5a51c'),
  ('adminPwHash','86acf6bd9833cac9467994c1453a90538fc809f77cd7abe2c8759da1dcdba7ee'),
  ('approver1','담당'), ('company','');
