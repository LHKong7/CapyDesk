/**
 * CapySpark's tool interface (docs/agent-runtime-design.md, "工具").
 *
 * A tool declares how it is approved and which paths it touches, so the
 * permission pipeline (capyspark/modules/permission.ts) needs no list of tool
 * names. Failures are thrown as errors (the loop turns them into error
 * results the model reads), or returned with `isError: true` to keep `details`.
 */
import type { ImageContent, TextContent, Tool, Usage } from "@earendil-works/pi-ai";

export interface ToolResult<D = unknown> {
  content: (TextContent | ImageContent)[];
  details?: D;
  /** Model usage of the tool itself (one that calls a model), recorded on its result message as pi does. */
  usage?: Usage;
  /** Report a failure without throwing; `details` stay available to the UI. */
  isError?: boolean;
  /** Skip the follow-up model call when every result of the batch sets it. */
  terminate?: boolean;
}

/** What a tool does, for the boundary and the change records. */
export type ToolAccess = "read" | "write" | "exec" | "gui" | "observe";

/**
 * How the approval modes treat it:
 * - `never`: only looks at things; never asked.
 * - `user`: asked in "我来审批"; runs without review in "智能体自审" (coordinates alone say nothing to a reviewer).
 * - `review`: asked in "我来审批"; checked by the reviewer model in "智能体自审".
 * - `signed`: the host requires a fresh device signature for each invocation in every mode.
 */
export type ToolApproval = "never" | "user" | "review" | "signed";

/**
 * Runs shell commands: the Agent Terminal (capyspark/terminal.ts) or a plain
 * child process. Throws `Error("aborted")` or `Error("timeout:<seconds>")`.
 */
export interface TerminalBackend {
  exec(
    command: string,
    cwd: string,
    options: {
      /** Output as it comes; a returned promise asks to wait with the next output until it settles (backpressure). */
      onData: (data: Buffer) => void | Promise<void>;
      signal?: AbortSignal;
      /** Seconds. */
      timeout?: number;
      env?: Record<string, string>;
    },
  ): Promise<{ exitCode: number | null }>;
}

/** How new images are encoded before they enter the conversation (the model's `inputLimits.images.resize`). */
export interface ImageResizeLimits {
  maxWidth: number;
  maxHeight: number;
  /** Maximum base64-encoded size. */
  maxBytes: number;
  jpegQuality: number;
  /**
   * Fit images to the limits (settings.json `images.autoResize`, default on).
   * Off: unsupported formats are still converted to PNG, but nothing is resized (pi's rule).
   */
  autoResize?: boolean;
}

export const DEFAULT_IMAGE_LIMITS: ImageResizeLimits = {
  maxWidth: 2000,
  maxHeight: 2000,
  maxBytes: 4.5 * 1024 * 1024,
  jpegQuality: 80,
};

export interface ToolContext {
  /** The agent's working directory; relative paths resolve against it. */
  cwd: string;
  signal: AbortSignal;
  /** Stream a partial result (the bash tool's output). Calls after `execute` settles are ignored. */
  onUpdate: (partial: ToolResult) => void;
  /** Variables for shell commands (CAPYSPARK_SESSION_ID, CAPYSPARK_MODEL, DISPLAY, …). */
  env: Record<string, string>;
  /** The agent's own scratch directory, for full outputs too long to return. */
  tmpDir: string;
  /** How `tmpDir` is named in what the model reads (the sandbox mounts it as /tmp). */
  tmpDirShown: string;
  terminal: TerminalBackend;
  /**
   * With a workspace boundary: whether a path a search found must be left
   * out of its results (CapyDesk's state directory, when a workspace contains it).
   */
  hidden?: (absolutePath: string) => boolean;
  /**
   * With a workspace boundary: check a path once more right before the tool
   * opens it, since it may have become a symlink after the call was checked
   * (while an approval card was open). Throws when the boundary refuses it.
   */
  checkPath?: (absolutePath: string, mode: "read" | "write") => void;
  /** Whether the current model accepts images. */
  modelAcceptsImages: boolean;
  /** The current model's id, if one is selected. */
  modelId?: string;
  imageLimits: ImageResizeLimits;
}

/** A JSON Schema object describing a tool's arguments. */
export type JsonSchema = Record<string, unknown>;

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- tools of every argument type share one list
export interface ToolDef<P = any, D = unknown> {
  name: string;
  /** Display name. */
  label: string;
  /** What the model reads about the tool. */
  description: string;
  parameters: JsonSchema;
  /**
   * Whether providers may constrain the model's arguments to the schema
   * (pi-ai's `Tool.constrainedSampling`); pi's read, bash, edit and write
   * prefer strict JSON schemas.
   */
  constrainedSampling?: Tool["constrainedSampling"];
  /** One line for the system prompt's tools section. */
  promptSnippet?: string;
  /** Lines for the system prompt's rules section. */
  promptGuidelines?: string[];
  /** `sequential`: a batch containing this tool runs one call at a time. */
  executionMode?: "parallel" | "sequential";
  access: ToolAccess;
  approval: ToolApproval;
  /** The paths a call reads or writes, for the boundary and change records. */
  paths?(args: P): { path: string; mode: "read" | "write" }[];
  /** Accept older argument shapes before validation. */
  prepareArguments?(raw: unknown): unknown;
  execute(toolCallId: string, args: P, ctx: ToolContext): Promise<ToolResult<D>>;
}
