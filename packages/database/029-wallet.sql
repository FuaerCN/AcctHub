CREATE INDEX wallet_debits ON ledger_entries(tenant,debit,posted_at DESC,event DESC);
CREATE INDEX wallet_credits ON ledger_entries(tenant,credit,posted_at DESC,event DESC);
