import { AdminDownloadTab } from "@/components/AdminDownloadTab";
import { ApiTab } from "@/components/ApiTab";
import { LogoMark } from "@/components/LogoMark";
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
import {
  Activity,
  Blocks,
  Braces,
  CloudDownload,
  CloudUpload,
  LayoutDashboard,
  type LucideIcon,
  Settings,
} from "lucide-react";
import { useEffect, useState } from "react";

const TAB_KEY = "tcs_admin_tab";
const TABS = ["overview", "telemetry", "upload", "download", "api", "mcp", "settings"] as const;
type TabName = (typeof TABS)[number];

/** The real tabs, in order, with the icon the nav shows beside each. */
const NAV = [
  { value: "overview", label: "Overview", icon: LayoutDashboard },
  { value: "telemetry", label: "Telemetry", icon: Activity },
  { value: "upload", label: "Upload", icon: CloudUpload },
  { value: "download", label: "Download", icon: CloudDownload },
  { value: "api", label: "API", icon: Braces },
  { value: "mcp", label: "MCP", icon: Blocks },
  { value: "settings", label: "Settings", icon: Settings },
] as const satisfies ReadonlyArray<{ value: TabName; label: string; icon: LucideIcon }>;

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
          The dashboard needs an admin token. This token still works on the files page.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Button asChild>
            <a href="/">Go to files</a>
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

  // Wider than the files page from xl up: the sidebar plus a
  // seven-column file table need the room, or filenames truncate and
  // every row's actions wrap.
  return (
    <div className="mx-auto w-full max-w-7xl px-4 py-6 sm:px-5 sm:py-8 xl:max-w-[96rem]">
      <header className="mb-6 flex items-center gap-3.5">
        <LogoMark className="size-11 sm:size-12" />
        <h1 className="text-xl font-bold tracking-tight sm:text-2xl">
          Telegram Cloud Storage — Admin
        </h1>
      </header>

      <div className="space-y-5">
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
          <Tabs
            value={tab}
            onValueChange={(v) => setTab(v as TabName)}
            className="gap-5 xl:flex-row xl:items-start xl:gap-5"
          >
            {/* One Tabs, two shapes: a scrollable pill bar on small
                screens, a sticky sidebar card from xl up (below that the
                table needs the full width, so the nav stays on top). Same triggers,
                same saved tab, same keyboard behaviour either way. */}
            <TabsList className="sticky top-3 z-10 flex w-full justify-start gap-1 overflow-x-auto border border-border/70 p-1.5 shadow-soft [scrollbar-width:none] xl:top-6 xl:w-44 xl:shrink-0 xl:flex-col xl:items-stretch xl:overflow-visible xl:rounded-2xl xl:p-2.5">
              {NAV.map((item) => (
                <TabsTrigger
                  key={item.value}
                  value={item.value}
                  className="xl:h-11 xl:flex-none xl:justify-start xl:px-3.5"
                >
                  <item.icon aria-hidden="true" />
                  {item.label}
                </TabsTrigger>
              ))}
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
