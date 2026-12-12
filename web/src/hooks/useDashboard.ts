import { api } from "@/lib/api";
import { cleanToken } from "@/lib/tokens";
import type { Channel, ChannelHealth, FileInfo, HealthMap, Stats } from "@/lib/types";
import { useCallback, useEffect, useRef, useState } from "react";

export const TOKEN_KEY = "tcs_admin_token";

export interface Dashboard {
  token: string;
  connected: boolean;
  connNote: string;
  connError: string | null;
  stats: Stats | null;
  statsError: string | null;
  channels: Channel[];
  channelsError: string | null;
  health: HealthMap;
  poolStatus: string;
  refreshingPool: boolean;
  files: FileInfo[];
  filesCursor: string | null;
  filesError: string | null;
  connect: (raw: string) => Promise<void>;
  disconnect: () => void;
  setTokenInput: (value: string) => void;
  tokenInput: string;
  loadStats: () => Promise<void>;
  loadChannels: () => Promise<void>;
  refreshPool: () => Promise<void>;
  toggleChannel: (channel: Channel, enabled: boolean) => Promise<void>;
  loadFiles: () => Promise<void>;
  resetFiles: () => void;
  refreshAll: () => Promise<void>;
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function useDashboard(): Dashboard {
  const [tokenInput, setTokenInput] = useState("");
  const [token, setToken] = useState("");
  const [connected, setConnected] = useState(false);
  const [connNote, setConnNote] = useState("Not connected.");
  const [connError, setConnError] = useState<string | null>(null);
  const [stats, setStats] = useState<Stats | null>(null);
  const [statsError, setStatsError] = useState<string | null>(null);
  const [channels, setChannels] = useState<Channel[]>([]);
  const [channelsError, setChannelsError] = useState<string | null>(null);
  const [health, setHealth] = useState<HealthMap>({});
  const [poolStatus, setPoolStatus] = useState("");
  const [refreshingPool, setRefreshingPool] = useState(false);
  const [files, setFiles] = useState<FileInfo[]>([]);
  const [filesCursor, setFilesCursor] = useState<string | null>(null);
  const [filesError, setFilesError] = useState<string | null>(null);
  const tokenRef = useRef("");
  const filesCursorRef = useRef<string | null>(null);
  const booted = useRef(false);

  const loadStats = useCallback(async () => {
    const t = tokenRef.current;
    if (!t) return;
    setStatsError(null);
    try {
      setStats(await api<Stats>(t, "/api/stats"));
    } catch (e) {
      setStatsError(errorText(e));
    }
  }, []);

  const loadChannels = useCallback(async () => {
    const t = tokenRef.current;
    if (!t) return;
    setChannelsError(null);
    try {
      const res = await api<{ channels: Channel[] }>(t, "/api/channels");
      setChannels(res.channels ?? []);
    } catch (e) {
      setChannelsError(errorText(e));
    }
  }, []);

  const loadFiles = useCallback(async () => {
    const t = tokenRef.current;
    if (!t) return;
    setFilesError(null);
    try {
      const cursor = filesCursorRef.current;
      const path = `/api/files?limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
      const res = await api<{ files: FileInfo[]; next_cursor: string | null }>(t, path);
      const rows = res.files ?? [];
      setFiles((prev) => (cursor ? prev.concat(rows) : rows));
      filesCursorRef.current = res.next_cursor ?? null;
      setFilesCursor(res.next_cursor ?? null);
    } catch (e) {
      setFilesError(errorText(e));
    }
  }, []);

  const resetFiles = useCallback(() => {
    filesCursorRef.current = null;
    setFilesCursor(null);
    setFiles([]);
  }, []);

  const refreshAll = useCallback(async () => {
    await loadStats();
    await loadChannels();
    resetFiles();
    await loadFiles();
  }, [loadStats, loadChannels, loadFiles, resetFiles]);

  // One "refresh everything" action for the pool: re-load the list and
  // stats, then health-check every bot. A per-bot failure shows on that
  // bot's row only and never hides the list.
  const refreshPool = useCallback(async () => {
    const t = tokenRef.current;
    if (!t) return;
    setRefreshingPool(true);
    setPoolStatus("Refreshing…");
    try {
      await loadChannels();
      await loadStats();
      const current = await api<{ channels: Channel[] }>(t, "/api/channels");
      const list = current.channels ?? [];
      setChannels(list);
      await Promise.all(
        list.map(async (c) => {
          try {
            const h = await api<ChannelHealth>(
              t,
              `/api/channels/${encodeURIComponent(c.id)}/health`,
            );
            setHealth((prev) => ({ ...prev, [c.id]: h }));
          } catch (e) {
            const failed: ChannelHealth = {
              channel_id: c.id,
              channel_name: c.name,
              bot_username: c.bot_username,
              telegram_bot_id: c.telegram_bot_id,
              reachable: false,
              last_checked_at: null,
              failed: true,
              error: errorText(e),
            };
            setHealth((prev) => ({ ...prev, [c.id]: failed }));
          }
        }),
      );
      setPoolStatus(`Refreshed ${new Date().toLocaleString()}.`);
    } finally {
      setRefreshingPool(false);
    }
  }, [loadChannels, loadStats]);

  const toggleChannel = useCallback(
    async (channel: Channel, enabled: boolean) => {
      const t = tokenRef.current;
      if (!t) return;
      try {
        await api(t, `/api/channels/${encodeURIComponent(channel.id)}`, {
          method: "PATCH",
          body: { enabled },
        });
        await loadChannels();
      } catch (e) {
        setChannelsError(errorText(e));
      }
    },
    [loadChannels],
  );

  const connect = useCallback(
    async (raw: string) => {
      const cleaned = cleanToken(raw);
      setConnError(null);
      if (!cleaned) {
        setConnError(
          "No usable token in that paste. Paste the admin API token (it starts with tcs_).",
        );
        return;
      }
      tokenRef.current = cleaned;
      setToken(cleaned);
      setTokenInput(cleaned);
      try {
        await api<Stats>(cleaned, "/api/stats");
      } catch (e) {
        const msg = errorText(e);
        if (msg.includes("401") || msg.includes("403")) {
          tokenRef.current = "";
          setToken("");
          try {
            localStorage.removeItem(TOKEN_KEY);
          } catch {
            // Storage may be unavailable; the token is simply not saved.
          }
          setConnError("Token rejected by the server (401/403). Check the token and try again.");
          setConnected(false);
          setConnNote("Not connected.");
          return;
        }
        setConnError(`Network error reaching this Worker: ${msg}`);
        setConnected(false);
        setConnNote("Not connected.");
        return;
      }
      try {
        localStorage.setItem(TOKEN_KEY, cleaned);
      } catch {
        // Storage may be unavailable; the session still works.
      }
      setConnected(true);
      setConnNote(`Connected to ${window.location.host}.`);
      await refreshAll();
    },
    [refreshAll],
  );

  const disconnect = useCallback(() => {
    tokenRef.current = "";
    setToken("");
    setTokenInput("");
    try {
      localStorage.removeItem(TOKEN_KEY);
    } catch {
      // Nothing to clear.
    }
    setConnected(false);
    setConnNote("Not connected.");
    setStats(null);
    setChannels([]);
    setFiles([]);
    setFilesCursor(null);
    setHealth({});
  }, []);

  // Auto-reconnect once from the saved token, exactly like the old page.
  useEffect(() => {
    if (booted.current) return;
    booted.current = true;
    let saved = "";
    try {
      saved = localStorage.getItem(TOKEN_KEY) ?? "";
    } catch {
      saved = "";
    }
    if (!saved) return;
    const cleaned = cleanToken(saved);
    if (cleaned && cleaned !== saved) {
      try {
        localStorage.setItem(TOKEN_KEY, cleaned);
      } catch {
        // Storage may be unavailable.
      }
    }
    if (cleaned) {
      setTokenInput(cleaned);
      setConnected(true);
      setConnNote("Reconnecting…");
      void connect(cleaned);
    }
  }, [connect]);

  return {
    token,
    connected,
    connNote,
    connError,
    stats,
    statsError,
    channels,
    channelsError,
    health,
    poolStatus,
    refreshingPool,
    files,
    filesCursor,
    filesError,
    connect,
    disconnect,
    setTokenInput,
    tokenInput,
    loadStats,
    loadChannels,
    refreshPool,
    toggleChannel,
    loadFiles,
    resetFiles,
    refreshAll,
  };
}
