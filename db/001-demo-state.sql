-- Synthetic test schema only. Apply using a dedicated test database/user.
CREATE TABLE IF NOT EXISTS aimh_demo_state (
 id TINYINT UNSIGNED NOT NULL PRIMARY KEY,
 state_json LONGTEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL,
 CONSTRAINT aimh_demo_single_row CHECK (id = 1),
 CONSTRAINT aimh_demo_valid_json CHECK (state_json IS NULL OR JSON_VALID(state_json))
) ENGINE=InnoDB;
INSERT INTO aimh_demo_state (id,state_json) VALUES (1,NULL)
 ON DUPLICATE KEY UPDATE id=id;
