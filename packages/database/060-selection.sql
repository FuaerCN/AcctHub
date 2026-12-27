ALTER TABLE pricing_rules ADD COLUMN premiums jsonb NOT NULL DEFAULT '{}'::jsonb,
 ADD CHECK(jsonb_typeof(premiums)='object' AND (mode='pick' OR premiums='{}'::jsonb));
