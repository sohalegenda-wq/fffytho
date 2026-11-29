CREATE TABLE users (
  id INTEGER PRIMARY KEY,
  username TEXT,
  blocked INTEGER NOT NULL DEFAULT 0 CHECK (blocked IN (0, 1)),
  started INTEGER NOT NULL DEFAULT 0 CHECK (started IN (0, 1)),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  last_seen INTEGER NOT NULL DEFAULT (unixepoch()),
  menu_id INTEGER,
  window_start INTEGER NOT NULL DEFAULT (unixepoch()),
  window_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE drafts (
  user_id INTEGER PRIMARY KEY REFERENCES users(id),
  step TEXT NOT NULL CHECK (step IN ('name', 'link', 'preview')),
  name TEXT,
  career_url TEXT,
  nonce TEXT NOT NULL
);

CREATE TABLE admin_flow (
  user_id INTEGER PRIMARY KEY REFERENCES users(id),
  step TEXT NOT NULL,
  application_id INTEGER,
  version INTEGER,
  mode TEXT,
  rating INTEGER,
  body TEXT,
  nonce TEXT NOT NULL
);

CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE applications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  username TEXT,
  player_name TEXT NOT NULL,
  name_key TEXT NOT NULL,
  career_url TEXT NOT NULL,
  career_key TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  admin_message_id INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'rated', 'rejected')),
  rating INTEGER CHECK (rating BETWEEN 1 AND 99),
  note TEXT,
  version INTEGER NOT NULL DEFAULT 0,
  UNIQUE (user_id, name_key, career_key),
  CHECK (
    (status = 'pending' AND rating IS NULL AND note IS NULL) OR
    (status = 'rated' AND rating IS NOT NULL AND length(note) > 0 AND note IS NOT NULL) OR
    (status = 'rejected' AND rating IS NULL AND length(note) > 0 AND note IS NOT NULL)
  )
);

CREATE INDEX applications_owner ON applications (user_id, id DESC);
CREATE INDEX applications_status ON applications (status, id DESC);
CREATE INDEX applications_recent ON applications (user_id, created_at);

CREATE TABLE broadcasts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  cursor INTEGER NOT NULL DEFAULT 0,
  max_user_id INTEGER NOT NULL,
  expanded INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('application', 'result', 'sync', 'broadcast')),
  application_id INTEGER REFERENCES applications(id),
  broadcast_id INTEGER REFERENCES broadcasts(id),
  target TEXT NOT NULL,
  body TEXT,
  version INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  ready_at INTEGER NOT NULL DEFAULT (unixepoch()),
  lease TEXT,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sent', 'failed', 'skipped')),
  last_error TEXT
);

CREATE INDEX outbox_ready ON outbox (ready_at, id) WHERE state = 'pending';
CREATE INDEX outbox_broadcast ON outbox (broadcast_id, state) WHERE broadcast_id IS NOT NULL;
CREATE INDEX outbox_application_order ON outbox (kind, application_id, id) WHERE state = 'pending';

CREATE TRIGGER application_created AFTER INSERT ON applications
BEGIN
  INSERT INTO outbox (kind, application_id, target) VALUES ('application', NEW.id, NEW.chat_id);
END;

CREATE TRIGGER application_message_saved AFTER UPDATE OF admin_message_id ON applications
WHEN NEW.status <> 'pending' AND OLD.admin_message_id IS NULL AND NEW.admin_message_id IS NOT NULL
BEGIN
  INSERT INTO outbox (kind, application_id, target) VALUES ('sync', NEW.id, NEW.chat_id);
END;

CREATE TRIGGER application_reviewed AFTER UPDATE OF version ON applications
WHEN NEW.version > OLD.version
BEGIN
  INSERT INTO outbox (kind, application_id, target, body, version)
    VALUES ('result', NEW.id, CAST(NEW.user_id AS TEXT), NEW.note, NEW.version);
  UPDATE outbox SET body = CASE NEW.status
    WHEN 'rated' THEN CASE OLD.status WHEN 'rated' THEN 'RATEPLAYER | ОЦЕНКА ОБНОВЛЕНА' ELSE 'RATEPLAYER | РЕЗУЛЬТАТ ОЦЕНКИ' END
      || char(10,10) || 'Игрок: ' || NEW.player_name || char(10) || 'Рейтинг: ' || NEW.rating || char(10) || 'Комментарий: ' || NEW.note
    ELSE 'RATEPLAYER | ЗАЯВКА ОТКЛОНЕНА' || char(10,10) || 'Игрок: ' || NEW.player_name || char(10) || 'Причина: ' || NEW.note
    END WHERE id = last_insert_rowid();
  INSERT INTO outbox (kind, application_id, target)
    SELECT 'sync', NEW.id, NEW.chat_id WHERE NEW.admin_message_id IS NOT NULL;
END;

CREATE TABLE processed_updates (
  id INTEGER PRIMARY KEY,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX processed_updates_age ON processed_updates (created_at);

CREATE TABLE user_leases (
  user_id INTEGER PRIMARY KEY,
  token TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
