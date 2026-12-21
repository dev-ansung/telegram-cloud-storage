// The curl flow, shared verbatim by /llms.txt, /docs, and /docs.md so
// the three can never teach different uploads. Sequential on purpose:
// correct first, then parallelize across bots (part_assignments).
// test/api-docs-quickstart.test.ts extracts this script from the
// rendered /llms.txt and executes it — twice, interrupted and resumed, plus failing runs —
// against the real router over mocks, so what is published is what
// CI runs. BASE/TOKEN/FILE are environment overrides for that reason
// as much as for readers.

export const CURL_QUICKSTART = `# A bash script (jq + curl >= 7.76), run whole rather than pasted line
# by line. It fails loud: an HTTP error, a missing field, or wrong
# bytes stop it, and an error body never becomes the download.
set -euo pipefail
BASE=\${BASE:-https://storage.example.com}
TOKEN=\${TOKEN:-tcs_example_not_a_real_token}
FILE=\${FILE:-./vacation.mp4}
SIZE=$(wc -c < "$FILE" | tr -d ' ')
# Detected, not assumed from the example name; set MIME_TYPE to override.
MIME_TYPE=\${MIME_TYPE:-$(file -b --mime-type "$FILE" 2>/dev/null ||
  echo application/octet-stream)}
case "$MIME_TYPE" in */*) ;; *) MIME_TYPE=application/octet-stream ;; esac
# A required JSON field: null or absent stops the script instead of
# flowing onward as the string "null".
field() { printf %s "$1" | jq -er --arg k "$2" '.[$k] // error("missing " + $k)'; }

# 1. Create the session. One Idempotency-Key per logical upload, never
#    a constant: same key + same request replays the original session,
#    so a finished upload's key returns upload_url: null, not a new
#    upload. To retry this upload after an interruption, re-run with
#    IDEMPOTENCY_KEY set to the key printed here; for a new upload,
#    leave it unset and a fresh key is generated.
IDEMPOTENCY_KEY=\${IDEMPOTENCY_KEY:-$(uuidgen 2>/dev/null ||
  od -An -N16 -tx1 /dev/urandom | tr -d '[:space:]')}
echo "Idempotency-Key: $IDEMPOTENCY_KEY"
BODY=$(jq -n --arg name "$(basename "$FILE")" --arg mime "$MIME_TYPE" \\
  --argjson size "$SIZE" '{filename: $name, mime_type: $mime, size: $size}')
CREATE=$(curl -sS --fail-with-body -X POST "$BASE/api/uploads" \\
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \\
  -H "Idempotency-Key: $IDEMPOTENCY_KEY" -d "$BODY")
UPLOAD_ID=$(field "$CREATE" upload_id)
UPLOAD_URL=$(field "$CREATE" upload_url)   # bearer secret: never log it
CHUNK=$(field "$CREATE" chunk_size)

# 2. Ask what is missing before sending anything. A fresh session lists
#    every part; a resumed one lists only what never landed, so a retry
#    at 99% sends the last 1%, not the file again. On resume, verify the
#    accepted_parts digests against your local chunks first -- same name
#    and size is not same file.
STATUS=$(curl -sS --fail-with-body "$BASE/api/uploads/$UPLOAD_ID" \\
  -H "Authorization: Bearer $TOKEN")
printf %s "$STATUS" | jq '{accepted_parts, missing_chunks}'
UPLOAD_URL=$(field "$STATUS" upload_url)
# Extract before the loop: a failure inside $(...) in a for list would
# not stop the script, and an empty missing_chunks must stay success.
MISSING=$(printf %s "$STATUS" | jq -r '.missing_chunks[]')

# 3. PUT each missing part's raw bytes. No bearer token: the signed
#    capability in upload_url authorizes this session, with /{part}
#    inserted before the query string. Every part but the last is
#    exactly chunk_size; the last is the remainder.
put_part() {
  dd if="$FILE" bs="$CHUNK" skip="$1" count=1 2>/dev/null | \\
    curl -sS --fail-with-body -X PUT --data-binary @- \\
      "\${UPLOAD_URL%%\\?*}/$1?\${UPLOAD_URL#*\\?}"
}
for i in $MISSING; do put_part "$i"; done
#    Faster: run missing parts in parallel, but only one part in flight
#    per channel_id in part_assignments. Same bytes again are idempotent.

# 4. Publish. Idempotent; the file ID equals the upload ID.
COMPLETE=$(curl -sS --fail-with-body -X POST \\
  "$BASE/api/uploads/$UPLOAD_ID/complete" -H "Authorization: Bearer $TOKEN")
field "$COMPLETE" file_id

# 5. Download: a signed link (15 minutes by default), or the same bytes
#    with your token at GET /api/files/$UPLOAD_ID/content. Range works
#    on both; files:download is required, files:read never gets bytes.
#    A fresh temp directory, so nothing local is ever overwritten; bytes
#    land in .part and are verified before the rename, so a failed or
#    corrupt transfer leaves no file that looks finished.
LINK_JSON=$(curl -sS --fail-with-body -X POST \\
  "$BASE/api/files/$UPLOAD_ID/download-url" -H "Authorization: Bearer $TOKEN")
LINK=$(field "$LINK_JSON" download_url)
OUT_DIR=$(mktemp -d "\${TMPDIR:-/tmp}/tcs-quickstart.XXXXXX")
COPY="$OUT_DIR/copy-of-$(basename "$FILE")"
curl -sS --fail-with-body "$LINK" -o "$COPY.part"
cmp "$FILE" "$COPY.part"
mv "$COPY.part" "$COPY"
# The range end is clamped to the file, so under 1 MiB this is all of it.
curl -sS --fail-with-body -H 'Range: bytes=0-1048575' "$LINK" \\
  -o "$OUT_DIR/first-megabyte.bin.part"
head -c 1048576 "$FILE" | cmp - "$OUT_DIR/first-megabyte.bin.part"
mv "$OUT_DIR/first-megabyte.bin.part" "$OUT_DIR/first-megabyte.bin"
echo "Verified downloads: $OUT_DIR"`;

/** The one-request path (§8.8), shared by the same three surfaces.
 *  test/single-upload.test.ts extracts it from /llms.txt and executes
 *  it, so it is CI-run like the multipart script above. */
export const SINGLE_UPLOAD_CURL = `# One chunk or less (16 MiB by default): raw bytes, one request, the
# published file back. URL-encode the filename; Content-Type is the
# file's own MIME type. One Idempotency-Key per logical upload --
# reuse it only to retry this exact upload (a lost response then
# returns the original file; different bytes under it are a 409).
set -euo pipefail
BASE=\${BASE:-https://storage.example.com}
TOKEN=\${TOKEN:-tcs_replace_me}
UPLOAD_KEY=\${UPLOAD_KEY:-$(uuidgen 2>/dev/null ||
  od -An -N16 -tx1 /dev/urandom | tr -d '[:space:]')}
echo "Idempotency-Key: $UPLOAD_KEY"
curl -sS --fail-with-body "$BASE/api/files?filename=subtitle.zh.srt" \\
  -H "Authorization: Bearer $TOKEN" \\
  -H "Idempotency-Key: $UPLOAD_KEY" \\
  -H 'Content-Type: application/x-subrip' \\
  --data-binary @subtitle.zh.srt`;
