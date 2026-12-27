ALTER TABLE topups ADD COLUMN next_check timestamptz DEFAULT now()+interval '2 minutes',
 ADD COLUMN attempts integer NOT NULL DEFAULT 0,
 ADD COLUMN review_needed boolean NOT NULL DEFAULT false;
CREATE INDEX topups_due ON topups(live,next_check,id) WHERE state IN ('unknown','pending') AND NOT review_needed;
