import type { SupportReportCategory } from "./types";

export const REPORT_ISSUE_EVENT = "shaberu:report-issue";

export const SUPPORT_CATEGORIES: ReadonlyArray<{
  id: SupportReportCategory;
  label: string;
  hint: string;
}> = [
  { id: "bug", label: "Bug", hint: "Something isn't working" },
  {
    id: "feature",
    label: "Feature Request",
    hint: "An idea for Shaberu",
  },
  { id: "audio", label: "Audio Issue", hint: "Voice or playback problem" },
];

export interface SupportMetadataSource {
  userAgent?: string;
  platform?: string;
  language?: string;
  timezone?: string;
  pageUrl?: string;
  screen?: { width: number; height: number };
  viewport?: { width: number; height: number };
  coarsePointer?: boolean;
  standalone?: boolean;
}

function readSupportMetadataSource(): SupportMetadataSource | null {
  if (typeof window === "undefined") return null;
  const nav = window.navigator;
  let timezone = "unknown";
  try {
    timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "unknown";
  } catch {
    // Keep the fallback when Intl is unavailable.
  }
  let coarsePointer: boolean | undefined;
  let standalone: boolean | undefined;
  if (typeof window.matchMedia === "function") {
    coarsePointer = window.matchMedia("(pointer: coarse)").matches;
    standalone = window.matchMedia("(display-mode: standalone)").matches;
  }
  return {
    userAgent: nav.userAgent,
    platform: (nav as Navigator & { platform?: string }).platform,
    language: nav.language,
    timezone,
    pageUrl: window.location.href,
    screen:
      typeof window.screen !== "undefined"
        ? { width: window.screen.width, height: window.screen.height }
        : undefined,
    viewport: { width: window.innerWidth, height: window.innerHeight },
    coarsePointer,
    standalone,
  };
}

/** Browser/device context attached automatically to every issue report. */
export function collectSupportMetadata(
  source?: SupportMetadataSource,
): Record<string, string> {
  const data = source ?? readSupportMetadataSource();
  if (!data) return {};
  const metadata: Record<string, string> = {
    user_agent: data.userAgent || "unknown",
    platform: data.platform || "unknown",
    language: data.language || "unknown",
    timezone: data.timezone || "unknown",
    page_url: data.pageUrl || "unknown",
  };
  if (data.screen) {
    metadata.screen = `${data.screen.width}x${data.screen.height}`;
  }
  if (data.viewport) {
    metadata.viewport = `${data.viewport.width}x${data.viewport.height}`;
  }
  if (typeof data.coarsePointer === "boolean") {
    metadata.touch = data.coarsePointer ? "yes" : "no";
  }
  if (typeof data.standalone === "boolean") {
    metadata.display_mode = data.standalone ? "standalone" : "browser";
  }
  return metadata;
}

export function openReportIssueModal(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(REPORT_ISSUE_EVENT));
}
