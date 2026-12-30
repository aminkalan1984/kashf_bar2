CREATE TABLE IF NOT EXISTS monitor_jobs (
  source text PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,
  state text NOT NULL DEFAULT 'queued',
  available bigint NOT NULL,
  failures integer NOT NULL DEFAULT 0,
  token text NOT NULL DEFAULT '',
  quota_day integer NOT NULL DEFAULT 0,
  used integer NOT NULL DEFAULT 0,
  policy jsonb,
  validators jsonb,
  last_start bigint
);
CREATE INDEX IF NOT EXISTS monitor_due ON monitor_jobs(state, available);
CREATE TABLE IF NOT EXISTS monitor_attempts (
  token text PRIMARY KEY,
  source text NOT NULL,
  started bigint NOT NULL,
  finished bigint,
  outcome text NOT NULL DEFAULT 'running',
  error text NOT NULL DEFAULT '',
  processed integer NOT NULL DEFAULT 0,
  version integer NOT NULL
);
CREATE INDEX IF NOT EXISTS attempt_history ON monitor_attempts(source, started DESC);
CREATE INDEX IF NOT EXISTS messages_source_date ON messages(source, published DESC, id);
CREATE TABLE IF NOT EXISTS reference_labels (
  id text PRIMARY KEY,
  message text NOT NULL,
  source text NOT NULL,
  reviewed bigint NOT NULL,
  predicted text NOT NULL,
  actual text NOT NULL,
  version integer NOT NULL
);
CREATE INDEX IF NOT EXISTS labels_by_source ON reference_labels(source, version, reviewed);
ALTER TABLE messages ADD COLUMN IF NOT EXISTS first_seen bigint, ADD COLUMN IF NOT EXISTS last_seen bigint;
CREATE INDEX IF NOT EXISTS messages_cursor ON messages(published,id);
