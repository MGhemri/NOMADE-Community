-- Dedicated sandbox database only; never mix journals across repositories or refs.
CREATE TABLE IF NOT EXISTS aimh_cas_operations (
 actor VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 idem_key VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 fingerprint CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 base_sha CHAR(40) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 marker CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 state ENUM('unknown','applied') NOT NULL DEFAULT 'unknown',
 commit_sha CHAR(40) CHARACTER SET ascii COLLATE ascii_bin NULL,
 created_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
 updated_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
 PRIMARY KEY(actor,idem_key),
 UNIQUE KEY(marker),
 CHECK ((state='unknown' AND commit_sha IS NULL) OR (state='applied' AND commit_sha IS NOT NULL))
) ENGINE=InnoDB;
