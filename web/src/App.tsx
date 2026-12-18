import { AdminDownloadTab } from "@/components/AdminDownloadTab";
import { ApiTab } from "@/components/ApiTab";
import { McpTab } from "@/components/McpTab";
import { OverviewTab } from "@/components/OverviewTab";
import { SettingsTab } from "@/components/SettingsTab";
import { TelemetryTab } from "@/components/TelemetryTab";
import { TokenBar } from "@/components/TokenBar";
import { UploadTab } from "@/components/UploadTab";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Toaster } from "@/components/ui/sonner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useDashboard } from "@/hooks/useDashboard";
import { useEffect, useState } from "react";

const TAB_KEY = "tcs_admin_tab";
const TABS = ["overview", "telemetry", "upload", "download", "api", "mcp", "settings"] as const;
type TabName = (typeof TABS)[number];

function savedTab(): TabName {
  try {
    const saved = localStorage.getItem(TAB_KEY) ?? "";
    if ((TABS as readonly string[]).includes(saved)) return saved as TabName;
  } catch {
    // Storage may be unavailable; fall back to Overview.
  }
  return "overview";
}

/**
 * A valid token at the wrong door. No tabs, no half-loaded dashboard:
 * one primary action back to the page this token does work on, and a
 * quiet way out. The token bar above stays usable either way.
 */
function NotAdminCard({ onUseDifferentToken }: { onUseDifferentToken: () => void }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>This token isn&apos;t an admin token</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="text-sm text-muted-foreground">
          It&apos;s valid, and it stays saved in this browser for the files page. The dashboard
          needs an admin token, with every scope — paste one above, or use this token where it
          works.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Button asChild>
            <a href="/">Go to your files</a>
          </Button>
          <Button variant="ghost" onClick={onUseDifferentToken}>
            Use a different token
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

export default function App() {
  const dash = useDashboard();
  const [tab, setTab] = useState<TabName>(savedTab);

  useEffect(() => {
    try {
      localStorage.setItem(TAB_KEY, tab);
    } catch {
      // Storage may be unavailable.
    }
  }, [tab]);

  return (
    <div className="mx-auto w-full max-w-5xl px-4 py-4">
      <header className="mb-4">
        <h1 className="text-2xl font-bold tracking-tight">Telegram Cloud Storage — Admin</h1>
        <p className="text-sm text-muted-foreground">
          Worker-served dashboard at {window.location.origin}. Live only — every number and list
          comes from this Worker&apos;s API. No mock data.
        </p>
      </header>

      <div className="space-y-4">
        <TokenBar
          tokenInput={dash.tokenInput}
          onTokenInput={dash.setTokenInput}
          connected={dash.connected}
          connNote={dash.connNote}
          connError={dash.connError}
          onConnect={() => void dash.connect(dash.tokenInput)}
          onDisconnect={dash.disconnect}
        />

        {dash.notAdmin ? (
          <NotAdminCard
            onUseDifferentToken={() => {
              dash.disconnect();
              document.getElementById("token")?.focus();
            }}
          />
        ) : (
          <Tabs value={tab} onValueChange={(v) => setTab(v as TabName)}>
            <TabsList className="sticky top-0 z-10 flex w-full justify-start overflow-x-auto">
              <TabsTrigger value="overview">Overview</TabsTrigger>
              <TabsTrigger value="telemetry">Telemetry</TabsTrigger>
              <TabsTrigger value="upload">Upload</TabsTrigger>
              <TabsTrigger value="download">Download</TabsTrigger>
              <TabsTrigger value="api">API</TabsTrigger>
              <TabsTrigger value="mcp">MCP</TabsTrigger>
              <TabsTrigger value="settings">Settings</TabsTrigger>
            </TabsList>
            <TabsContent value="overview">
              <OverviewTab
                stats={dash.stats}
                statsError={dash.statsError}
                connected={dash.connected}
                onRefresh={() => void dash.refreshAll()}
              />
            </TabsContent>
            <TabsContent value="telemetry">
              <TelemetryTab
                token={dash.token}
                connected={dash.connected}
                channels={dash.channels}
              />
            </TabsContent>
            <TabsContent value="upload">
              <UploadTab
                token={dash.token}
                connected={dash.connected}
                channels={dash.channels}
                onUploaded={async () => {
                  dash.resetFiles();
                  await dash.loadFiles();
                  await dash.loadStats();
                }}
                onViewDownload={() => setTab("download")}
              />
            </TabsContent>
            <TabsContent value="download">
              <AdminDownloadTab
                token={dash.token}
                onChanged={async () => {
                  dash.resetFiles();
                  await dash.loadFiles();
                  await dash.loadStats();
                }}
              />
            </TabsContent>
            <TabsContent value="api">
              <ApiTab />
            </TabsContent>
            <TabsContent value="mcp">
              <McpTab />
            </TabsContent>
            <TabsContent value="settings">
              <SettingsTab
                token={dash.token}
                channels={dash.channels}
                channelsError={dash.channelsError}
                health={dash.health}
                poolStatus={dash.poolStatus}
                refreshingPool={dash.refreshingPool}
                onRefreshPool={() => void dash.refreshPool()}
                onToggleChannel={dash.toggleChannel}
                onPoolChanged={async () => {
                  await dash.loadChannels();
                  await dash.loadStats();
                }}
              />
            </TabsContent>
          </Tabs>
        )}
      </div>
      <Toaster />
    </div>
  );
}
