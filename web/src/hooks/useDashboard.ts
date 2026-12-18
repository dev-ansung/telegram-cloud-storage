import { api, connectFailure } from "@/lib/api";
import { isAdminScopes } from "@/lib/token-presets";
import { cleanToken, saveToken, savedToken } from "@/lib/tokens";
import type { Channel, ChannelHealth, FileInfo, HealthMap, Me, Stats } from "@/lib/types";
import { useCallback, useEffect, useRef, useState } from "react";

export interface Dashboard {
  token: string;
  connected: boolean;
  /** A valid token without every admin scope: saved for the files page,
   *  but no dashboard data is loaded for it. */
  notAdmin: boolean;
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
  const [notAdmin, setNotAdmin] = useState(false);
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

  // Drop everything the previous token loaded, so a token switch (or a
  // failed one) never leaves another token's numbers on screen.
  const clearData = useCallback(() => {
    setStats(null);
    setStatsError(null);
    setChannels([]);
    setChannelsError(null);
    setHealth({});
    setPoolStatus("");
    setFilesError(null);
    resetFiles();
  }, [resetFiles]);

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

  // The probe is /api/me, never a data endpoint: a custom token holding
  // one dashboard scope (stats:read, say) must not walk into a dashboard
  // where every other tab 403s. Only a full-scope admin token connects.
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
      setTokenInput(cleaned);
      setNotAdmin(false);
      // Nothing from the previous token survives a switch, whatever the
      // probe answers; the new token is only armed once it is an admin.
      tokenRef.current = "";
      setToken("");
      setConnected(false);
      setConnNote("Connecting…");
      clearData();
      let me: Me;
      try {
        me = await api<Me>(cleaned, "/api/me");
      } catch (e) {
        const failure = connectFailure(e);
        if (failure.forget) saveToken("");
        setConnNote("Not connected.");
        setConnError(failure.message);
        return;
      }
      // Valid either way, so it stays saved: a limited token still works
      // on the files page, it just never loads dashboard data here.
      saveToken(cleaned);
      if (!isAdminScopes(me.scopes)) {
        setConnNote("Not connected.");
        setNotAdmin(true);
        return;
      }
      tokenRef.current = cleaned;
      setToken(cleaned);
      setConnected(true);
      setConnNote(`Connected to ${window.location.host}.`);
      await refreshAll();
    },
    [refreshAll, clearData],
  );

  const disconnect = useCallback(() => {
    tokenRef.current = "";
    setToken("");
    setTokenInput("");
    saveToken("");
    setConnected(false);
    setNotAdmin(false);
    setConnError(null);
    setConnNote("Not connected.");
    clearData();
  }, [clearData]);

  // Auto-reconnect once from the saved token, exactly like the old page.
  useEffect(() => {
    if (booted.current) return;
    booted.current = true;
    const saved = savedToken();
    if (!saved) return;
    const cleaned = cleanToken(saved);
    if (cleaned && cleaned !== saved) saveToken(cleaned);
    if (cleaned) {
      void connect(cleaned);
    }
  }, [connect]);

  return {
    token,
    connected,
    notAdmin,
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
