-- RFC-0024: liveness comes from the relation tables, and deletion works on sets.

DROP TABLE job_object_items;
DELETE FROM jobs WHERE status != 'completed';
DELETE FROM artifact_versions WHERE state IN ('deleting', 'deleted');
DROP INDEX idx_jobs_active_delete_target;

DROP INDEX idx_objects_deletion;
DROP INDEX idx_objects_kind_uploaded;
ALTER TABLE objects DROP COLUMN narinfo_ref_count;
ALTER TABLE objects DROP COLUMN version_member_count;
CREATE INDEX idx_objects_deleting ON objects(kind, r2_key) WHERE state = 'deleting';
CREATE INDEX idx_objects_pending ON objects(uploaded_at) WHERE state = 'pending';

-- Covered by idx_upload_sessions_active_key, and a table of a few rows.
DROP INDEX idx_upload_sessions_key;
DROP INDEX idx_gc_policies_updated;
