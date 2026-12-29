-- 开店数量、发展下级与商品转供是三项独立授权。
ALTER TABLE branch_controls ADD COLUMN extra_levels integer NOT NULL DEFAULT 0 CHECK(extra_levels BETWEEN 0 AND 31);
