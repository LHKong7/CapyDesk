/** Client-safe types shared by the API route and the web UI. */

export interface DesktopInfo {
  running: boolean;
  /** Running and the desktop session process is alive. */
  healthy: boolean;
  display: number | null;
  width: number | null;
  height: number | null;
  session: string | null;
  passwordProtected: boolean;
  startedAt: string | null;
}

export type DesktopAction = "start" | "stop" | "restart";

export interface DesktopActionRequest {
  action: DesktopAction;
  /** Which desktop; defaults to "main", the only one until the desktop pool exists. */
  desktop?: string;
  /** e.g. "1920x1080" — only used by start/restart. */
  resolution?: string;
  /** "auto" or a known session name — only used by start/restart. */
  session?: string;
}

export interface DesktopErrorBody {
  error: string;
  hint?: string;
}

export const RESOLUTION_PRESETS = [
  "1280x720",
  "1366x768",
  "1600x900",
  "1920x1080",
  "2560x1440",
] as const;
