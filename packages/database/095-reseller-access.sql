ALTER TABLE accounts ADD COLUMN reseller_addresses inet[] NOT NULL DEFAULT '{}'
 CHECK(cardinality(reseller_addresses)<=100);
GRANT UPDATE(reseller_addresses) ON accounts TO accthub_runtime;
