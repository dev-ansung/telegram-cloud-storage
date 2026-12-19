-- Alias rows are bound to the signing-secret generation that minted
-- them (issue #14, TECHNICAL.md §12.5). A row holds claims, not a
-- signed capability, so without this column rotating SIGNING_SECRET
-- would leave the resolver re-signing old claims under the new key
-- and rotation would not revoke short links the way it revokes every
-- signed link.
--
-- The value is a domain-separated HMAC of a fixed label under the
-- secret (src/auth/signing.ts), never the secret, and it is cleared
-- with the target on revocation and expiry.
--
-- Existing rows stay NULL and fail closed. Backfilling the current
-- generation would assert a provenance nobody recorded, and aliases
-- are short-lived by design (15 minutes by default, 24 hours at the
-- configured cap), so upgrading costs at most the links minted in
-- that window. Their tombstones stay, so no name is ever recycled.

ALTER TABLE share_aliases ADD COLUMN key_generation TEXT;
