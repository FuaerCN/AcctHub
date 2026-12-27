-- 同一租户内业务键永久唯一，终态记录用于判断重放。
CREATE TABLE jobs (
  tenant text NOT NULL CHECK (length(tenant) > 0),
  job_key text NOT NULL CHECK (length(job_key) > 0),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  status text NOT NULL DEFAULT 'ready' CHECK (status IN ('ready','leased','done','dead','unknown')),
  generation integer NOT NULL DEFAULT 0 CHECK (generation >= 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  error_code text,
  PRIMARY KEY (tenant, job_key)
);

-- 等待中按下次运行时间排序，运行中按租约到期时间排序。
CREATE INDEX jobs_due ON jobs (tenant, available_at, job_key)
  WHERE status IN ('ready','leased');
