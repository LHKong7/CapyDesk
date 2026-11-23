/**
 * How tool calls are presented in the chat and on the desktop overlay.
 * Client-safe.
 */
import { screenshotGeometry } from "./coords";

type Args = Record<string, unknown>;

const str = (value: unknown, max = 80) => {
  const text = typeof value === "string" ? value : value === undefined ? "" : JSON.stringify(value);
  const line = text.split("\n")[0];
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

const num = (value: unknown) => (typeof value === "number" ? Math.round(value) : Number(value));

const DIRECTIONS: Record<string, string> = { up: "向上", down: "向下", left: "向左", right: "向右" };

/** Short Chinese label and one-line summary for a tool call. */
export function describeTool(name: string, args: Args = {}): { label: string; summary: string } {
  switch (name) {
    case "bash":
      return { label: "终端命令", summary: str(args.command) };
    case "read":
      return { label: "读取文件", summary: str(args.path) };
    case "write":
      return { label: "写入文件", summary: str(args.path) };
    case "edit":
      return { label: "编辑文件", summary: str(args.path) };
    case "read_document":
      return { label: "读取文档", summary: str(args.path) };
    case "edit_document":
      return { label: "修改文档", summary: str(args.path) };
    case "edit_spreadsheet":
      return { label: "修改表格", summary: str(args.path) };
    case "create_document":
      return { label: "创建文档", summary: str(args.path) };
    case "grep":
      return { label: "搜索内容", summary: str(args.pattern) };
    case "find":
      return { label: "查找文件", summary: str(args.pattern ?? args.path) };
    case "ls":
      return { label: "列出目录", summary: str(args.path ?? ".") };
    case "screenshot":
      return { label: "截图", summary: "查看桌面" };
    case "click": {
      const count = num(args.count ?? 1);
      const label =
        count === 2 ? "双击" : count === 3 ? "三击" : args.button === "right" ? "右键点击" : args.button === "middle" ? "中键点击" : "点击";
      return { label, summary: `(${num(args.x)}, ${num(args.y)})` };
    }
    case "type_text":
      return { label: "输入文字", summary: `“${str(args.text, 60)}”` };
    case "press_keys":
      return { label: "按键", summary: str(args.keys) };
    case "scroll":
      return { label: "滚动", summary: `${DIRECTIONS[String(args.direction)] ?? args.direction} ${num(args.amount ?? 5)} 格` };
    case "drag":
      return {
        label: "拖拽",
        summary: `(${num(args.from_x)}, ${num(args.from_y)}) → (${num(args.to_x)}, ${num(args.to_y)})`,
      };
    case "move_mouse":
      return { label: "移动鼠标", summary: `(${num(args.x)}, ${num(args.y)})` };
    case "open_app":
      return { label: "打开应用", summary: str(args.command) };
    case "wait":
      return { label: "等待", summary: `${num(args.seconds)} 秒` };
    default:
      return { label: name, summary: str(args, 60) };
  }
}

export interface OverlayPoint {
  x: number;
  y: number;
  to?: { x: number; y: number };
}

/**
 * Where a pointer action lands on the desktop, in desktop pixels. Tool
 * arguments are in screenshot pixels (see lib/agent/coords.ts).
 */
export function overlayPoint(
  name: string,
  args: Args,
  desktopWidth: number,
  desktopHeight: number,
): OverlayPoint | null {
  const { scale } = screenshotGeometry(desktopWidth, desktopHeight);
  const map = (x: unknown, y: unknown) => {
    const px = num(x);
    const py = num(y);
    if (!Number.isFinite(px) || !Number.isFinite(py)) return null;
    return { x: px * scale, y: py * scale };
  };
  if (name === "drag") {
    const from = map(args.from_x, args.from_y);
    const to = map(args.to_x, args.to_y);
    return from && to ? { ...from, to } : null;
  }
  if (name === "click" || name === "scroll" || name === "move_mouse") return map(args.x, args.y);
  return null;
}
