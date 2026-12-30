-- RFC-0027: totals of a version, so that lists do not have to read its members.

ALTER TABLE artifact_versions ADD COLUMN file_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE artifact_versions ADD COLUMN total_bytes INTEGER NOT NULL DEFAULT 0;

UPDATE artifact_versions SET (file_count, total_bytes) = (
  SELECT COALESCE(SUM(members) + COUNT(*), 0), COALESCE(SUM(bytes), 0)
  FROM (
    SELECT COUNT(*) AS members, SUM(narinfo.size) + nar.size AS bytes
    FROM artifact_version_members member
    JOIN objects narinfo ON narinfo.r2_key = member.narinfo_key
    JOIN narinfo_refs ref ON ref.narinfo_key = member.narinfo_key
    JOIN objects nar ON nar.r2_key = ref.nar_key
    WHERE member.version_id = artifact_versions.version_id
    GROUP BY nar.r2_key
  )
);
