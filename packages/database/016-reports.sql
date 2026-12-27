CREATE INDEX ledger_tenant_posted ON ledger_entries(tenant,posted_at);
CREATE TABLE finance_status (
  tenant uuid PRIMARY KEY REFERENCES tenants(tenant),
  checked_at timestamptz NOT NULL,
  issues integer NOT NULL CHECK (issues >= 0)
);
CREATE TABLE finance_alerts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant uuid NOT NULL REFERENCES tenants(tenant),
  checked_at timestamptz NOT NULL,
  issues integer NOT NULL CHECK(issues>0),
  samples jsonb NOT NULL CHECK(jsonb_typeof(samples)='object')
);
CREATE INDEX finance_alerts_recent ON finance_alerts(tenant,checked_at DESC);
CREATE TRIGGER alert_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON finance_alerts
FOR EACH STATEMENT EXECUTE FUNCTION ledger_refuse_change();
