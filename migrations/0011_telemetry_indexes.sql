-- 0011_telemetry_indexes.sql
-- Telemetry keeps the one index its queries use (TECHNICAL.md §17).
--
-- D1 bills rows written per table row plus per index, and 0003 gave
-- telemetry_events four indexes: with the table and its TEXT primary
-- key, every event cost about six rows written against the free
-- tier's 100,000/day. The actual queries (src/telemetry/repository.ts)
-- are all by day: list one hot day, MIN(day) seeks for the oldest
-- unarchived day, delete archived days older than yesterday. Category,
-- request, channel, name, outcome, and audit filtering happens in
-- memory over the one loaded day, and nothing queries by actor at
-- all. So idx_telemetry_day_time stays and the rest go: a telemetry
-- row now costs about three rows written (table, primary key, day
-- index).
--
-- Index drops only, so the code runs identically before and after this
-- migration, so applying it is purely the write saving. Fresh installs
-- run 0003 then this, ending in the same place.

DROP INDEX IF EXISTS idx_telemetry_request;
DROP INDEX IF EXISTS idx_telemetry_category_day;
DROP INDEX IF EXISTS idx_telemetry_actor_day;
