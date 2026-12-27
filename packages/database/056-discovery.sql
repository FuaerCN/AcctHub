-- 标签仅用于目录检索，不参与成交定价。
ALTER TABLE offers ADD COLUMN tags jsonb NOT NULL DEFAULT '[]'
 CHECK(jsonb_typeof(tags)='array' AND jsonb_array_length(tags)<=12);
