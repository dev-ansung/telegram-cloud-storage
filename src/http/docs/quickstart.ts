// The curl flow, shared verbatim by /llms.txt, /docs, and /docs.md so
// the three can never teach different uploads. Sequential on purpose:
// correct first, then parallelize across bots (part_assignments).
// test/api-docs-flow.test.ts runs this same flow against mocks.

export const CURL_QUICKSTART = `BASE=https://storage.example.com
TOKEN=tcs_example_not_a_real_token
FILE=./vacation.mp4
SIZE=$(wc -c < "$FILE" | tr -d ' ')

# 1. Create the session. The Idempotency-Key makes a lost response safe
#    to retry: same key, same request, same session.
CREATE=$(curl -sS -X POST "$BASE/api/uploads" \\
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \\
  -H 'Idempotency-Key: vacation-1' \\
  -d "{\\"filename\\":\\"vacation.mp4\\",\\"mime_type\\":\\"video/mp4\\",\\"size\\":$SIZE}")
UPLOAD_ID=$(printf %s "$CREATE" | jq -r .upload_id)
UPLOAD_URL=$(printf %s "$CREATE" | jq -r .upload_url)   # bearer secret: never log it
CHUNK=$(printf %s "$CREATE" | jq -r .chunk_size)
TOTAL=$(printf %s "$CREATE" | jq -r .total_chunks)

# 2. PUT each part's raw bytes. No bearer token: the signed capability
#    in upload_url authorizes this session, with /{part} inserted
#    before the query string. Every part but the last is exactly
#    chunk_size; the last is the remainder.
put_part() {
  dd if="$FILE" bs="$CHUNK" skip="$1" count=1 2>/dev/null | \\
    curl -sS -X PUT --data-binary @- "\${UPLOAD_URL%%\\?*}/$1?\${UPLOAD_URL#*\\?}"
}
i=0; while [ "$i" -lt "$TOTAL" ]; do put_part "$i"; i=$((i + 1)); done
#    Faster: run parts in parallel, but only one part in flight per
#    channel_id in part_assignments. Same bytes again are idempotent.

# 3. Interrupted? Resume. Verify accepted_parts digests against your
#    local chunks first -- same name and size is not same file -- then
#    send only what is missing, with the fresh upload_url.
STATUS=$(curl -sS "$BASE/api/uploads/$UPLOAD_ID" -H "Authorization: Bearer $TOKEN")
printf %s "$STATUS" | jq '{accepted_parts, missing_chunks}'
UPLOAD_URL=$(printf %s "$STATUS" | jq -r .upload_url)
for i in $(printf %s "$STATUS" | jq -r '.missing_chunks[]'); do put_part "$i"; done

# 4. Publish. Idempotent; the file ID equals the upload ID.
curl -sS -X POST "$BASE/api/uploads/$UPLOAD_ID/complete" \\
  -H "Authorization: Bearer $TOKEN"

# 5. Download: a signed link (15 minutes by default), or the same bytes
#    with your token at GET /api/files/$UPLOAD_ID/content. Range works
#    on both; files:download is required, files:read never gets bytes.
LINK=$(curl -sS -X POST "$BASE/api/files/$UPLOAD_ID/download-url" \\
  -H "Authorization: Bearer $TOKEN" | jq -r .download_url)
curl -sS "$LINK" -o vacation.copy.mp4
curl -sS -H 'Range: bytes=0-1048575' "$LINK" -o first-megabyte.bin`;
