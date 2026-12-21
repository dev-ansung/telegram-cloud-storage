-- Last four characters of each API token, for telling tokens apart in
-- the admin list (TECHNICAL.md §12.1). The token itself stays hash-only.
-- NULL for rows that predate this column — verification backfills it the
-- next time the token is presented, so no token needs reissuing.
ALTER TABLE api_tokens ADD COLUMN token_suffix TEXT;
