-- 读取、导出和密钥轮换是历史事实。与账本采用相同的追加约束，防止维护时误覆盖。
CREATE TRIGGER access_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON admin_access
 FOR EACH STATEMENT EXECUTE FUNCTION ledger_refuse_change();
CREATE TRIGGER card_rotation_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON card_rotations
 FOR EACH STATEMENT EXECUTE FUNCTION ledger_refuse_change();
CREATE TRIGGER data_rotation_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON data_rotations
 FOR EACH STATEMENT EXECUTE FUNCTION ledger_refuse_change();
CREATE TRIGGER card_tag_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON card_key_tags
 FOR EACH STATEMENT EXECUTE FUNCTION ledger_refuse_change();
CREATE TRIGGER data_tag_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON data_key_tags
 FOR EACH STATEMENT EXECUTE FUNCTION ledger_refuse_change();
