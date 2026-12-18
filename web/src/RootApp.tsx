import { DownloadTab } from "@/components/DownloadTab";
import { UploadCard } from "@/components/UploadCard";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Toaster } from "@/components/ui/sonner";
import { ApiError, api } from "@/lib/api";
import { cleanToken, saveToken, savedToken } from "@/lib/tokens";
import type { FileInfo, Me } from "@/lib/types";
import { useCallback, useEffect, useRef, useState } from "react";

/**
 * The simple page at /: drop a file, see your files. Any valid token
 * works; /api/me says what it may do, and every control is gated on the
 * exact scope behind it — no button that can only ever 403.
 * The saved token is the dashboard's own key — sign in once per device.
 * This page never calls /api/channels or /api/stats.
 */
export default function RootApp() {
  const [token, setToken] = useState("");
  const [me, setMe] = useState<Me | null>(null);
  const [input, setInput] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [files, setFiles] = useState<FileInfo[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [filesError, setFilesError] = useState<string | null>(null);
  const cursorRef = useRef<string | null>(null);
  const booted = useRef(false);

  const loadFiles = useCallback(async (t: string) => {
    setFilesError(null);
    try {
      const c = cursorRef.current;
      const path = `/api/files?limit=50${c ? `&cursor=${encodeURIComponent(c)}` : ""}`;
      const res = await api<{ files: FileInfo[]; next_cursor: string | null }>(t, path);
      setFiles((prev) => (c ? prev.concat(res.files ?? []) : (res.files ?? [])));
      cursorRef.current = res.next_cursor ?? null;
      setCursor(res.next_cursor ?? null);
    } catch (e) {
      setFilesError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  const refresh = useCallback(async () => {
    cursorRef.current = null;
    setCursor(null);
    if (token) await loadFiles(token);
  }, [token, loadFiles]);

  const signIn = useCallback(
    async (raw: string) => {
      const cleaned = cleanToken(raw);
      setError(null);
      if (!cleaned) {
        setError("Enter your password or token.");
        return;
      }
      try {
        const who = await api<Me>(cleaned, "/api/me");
        saveToken(cleaned);
        setToken(cleaned);
        setMe(who);
        cursorRef.current = null;
        if (who.scopes.includes("files:read")) await loadFiles(cleaned);
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) {
          saveToken("");
          setError("That password or token was not accepted.");
        } else {
          setError(e instanceof Error ? e.message : String(e));
        }
      }
    },
    [loadFiles],
  );

  useEffect(() => {
    if (booted.current) return;
    booted.current = true;
    const saved = savedToken();
    if (saved) void signIn(saved);
  }, [signIn]);

  const signOut = () => {
    saveToken("");
    setToken("");
    setMe(null);
    setFiles([]);
    setInput("");
  };

  if (!me) {
    return (
      <div className="mx-auto flex min-h-screen w-full max-w-sm flex-col justify-center px-4">
        <h1 className="mb-1 text-2xl font-bold tracking-tight">Telegram Cloud Storage</h1>
        <p className="mb-6 text-sm text-muted-foreground">Your files, stored in Telegram.</p>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="rootToken">Password or token</Label>
            <Input
              id="rootToken"
              type="password"
              autoComplete="current-password"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void signIn(input);
              }}
            />
          </div>
          <Button className="w-full" onClick={() => void signIn(input)}>
            Sign in
          </Button>
          {error ? (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}
        </div>
        <Toaster />
      </div>
    );
  }

  // Exact scopes, not near misses: an upload that cannot complete is a
  // drop zone that only ever fails at the end, so create AND complete
  // gate it. The rest of the flow is best-effort: the resume lookup on
  // file pick and cancel both swallow a refusal, so missing uploads:read
  // or uploads:cancel degrades the flow instead of breaking it.
  const canUpload = me.scopes.includes("uploads:create") && me.scopes.includes("uploads:complete");
  const canList = me.scopes.includes("files:read");

  return (
    <div className="mx-auto w-full max-w-5xl px-4 py-4">
      <header className="mb-4 flex items-start justify-between gap-4">
        <h1 className="text-2xl font-bold tracking-tight">Telegram Cloud Storage</h1>
        <div className="flex shrink-0 items-center gap-3 pt-1 text-sm">
          <a className="text-muted-foreground underline" href="/dashboard">
            Dashboard →
          </a>
          <button type="button" className="text-muted-foreground underline" onClick={signOut}>
            Sign out
          </button>
        </div>
      </header>
      <div className="space-y-4">
        {canUpload ? <UploadCard token={token} connected onUploaded={refresh} /> : null}
        {canList ? (
          <DownloadTab
            token={token}
            files={files}
            filesCursor={cursor}
            filesError={filesError}
            onRefresh={() => void refresh()}
            onNextPage={() => void loadFiles(token)}
            onFilesChanged={refresh}
            canDownload={me.scopes.includes("files:download")}
            canDelete={me.scopes.includes("files:delete")}
            simple
          />
        ) : null}
        {canUpload && !canList ? (
          <p className="text-sm text-muted-foreground">This token cannot list files.</p>
        ) : null}
        {!canUpload && !canList ? (
          <Card>
            <CardHeader>
              <CardTitle>This token can&apos;t upload or list files</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <p className="text-sm text-muted-foreground">
                It&apos;s valid, but its scopes don&apos;t cover anything on this page. Use a
                different token to upload or see files.
              </p>
              <Button onClick={signOut}>Use a different token</Button>
            </CardContent>
          </Card>
        ) : null}
      </div>
      <Toaster />
    </div>
  );
}
