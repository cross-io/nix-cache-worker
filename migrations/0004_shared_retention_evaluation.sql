-- RFC-0026: retention is evaluated in memory, so a GC run keeps no scan state.

DROP TABLE gc_policy_matches;
DROP TABLE gc_scan_versions;
