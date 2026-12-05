-- D8-6: an unlogged write makes no WAL, so the limiter never waits for a replica (a GET stays fast with both replicas down).
-- The counters are empty on a promoted replica after a failover: one minute of limits lost.
ALTER TABLE rate_limits SET UNLOGGED;
