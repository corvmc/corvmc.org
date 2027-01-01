-- The Operations seat for the finance reviewer job (#3560).
-- `operations-rows.ts` is the seed's copy of this row.
INSERT OR IGNORE INTO group_position (id, group_id, name, is_chair, job) VALUES
	('operations-finance_reviewer', 'operations', 'Finance reviewer', 0, 'finance_reviewer');
