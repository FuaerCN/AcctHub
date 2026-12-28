-- 展示属性与内容一起按版本追加，避免帮助分类和公告受众在编辑时错位。
ALTER TABLE shop_articles ADD COLUMN presentation jsonb
 CHECK (presentation IS NULL OR (jsonb_typeof(presentation)='object'
 AND coalesce(presentation->>'audience','storefront') IN ('storefront','direct_downlines')));
