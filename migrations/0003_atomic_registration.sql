-- RFC-0025: a version is stored in one transaction, so it has no lifecycle state.

DROP TABLE artifact_version_pending_members;
DELETE FROM artifact_versions WHERE state != 'active';
ALTER TABLE artifact_versions DROP COLUMN state;
