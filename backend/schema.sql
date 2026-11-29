-- 文言凿空 · 贡献审核库（Cloudflare D1 / SQLite）
-- 版次数据不改写：每次通过审核都插入一条新的 revisions 记录，
-- settings.current_rev 指向当前生效版次；回滚 = 复制旧版次成新版次。

CREATE TABLE IF NOT EXISTS settings (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS revisions (
  rev        INTEGER PRIMARY KEY,
  parent     INTEGER,
  payload    TEXT NOT NULL,
  summary    TEXT,
  author     TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS contributions (
  id            TEXT PRIMARY KEY,
  kind          TEXT NOT NULL,
  aid           TEXT,
  target        TEXT,
  payload       TEXT NOT NULL,
  base_rev      INTEGER NOT NULL,
  old_value     TEXT,
  note          TEXT,
  author        TEXT,
  status        TEXT NOT NULL DEFAULT 'pending',
  reject_reason TEXT,
  created_at    TEXT NOT NULL,
  reviewed_at   TEXT,
  reviewed_by   TEXT,
  applied_rev   INTEGER,
  ip_hash       TEXT
);

CREATE INDEX IF NOT EXISTS idx_contrib_status ON contributions(status, created_at);
CREATE INDEX IF NOT EXISTS idx_contrib_aid    ON contributions(aid, created_at);

CREATE TABLE IF NOT EXISTS rate (
  k  TEXT PRIMARY KEY,
  n  INTEGER NOT NULL,
  ts INTEGER NOT NULL
);

INSERT OR IGNORE INTO settings (k, v) VALUES ('schema_version', '1');
INSERT OR IGNORE INTO settings (k, v) VALUES ('current_rev', '1');
INSERT OR IGNORE INTO revisions (rev, parent, payload, summary, author, created_at)
VALUES (1, NULL, '{"edits":{},"inserts":[],"trans":{},"trx":{},"entries":[]}', '初始版本', 'system', '2026-11-28T00:00:00.000Z');
