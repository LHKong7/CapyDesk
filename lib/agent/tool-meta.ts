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

/**
 * A browser tool's element: what the page says it is (`target`, added by
 * CapySpark's browser module before approval, or shown from the result) and its ref.
 */
const pageElement = (args: Args) => {
  const ref = typeof args.ref === "string" ? args.ref : "";
  return typeof args.target === "string" && args.target ? `${str(args.target, 60)}${ref ? ` [${ref}]` : ""}` : ref;
};

/** Short Chinese label and one-line summary for a tool call. */
export function describeTool(name: string, args: Args = {}): { label: string; summary: string } {
  switch (name) {
    case "bash":
      return { label: "终端命令", summary: str(args.command) };
    case "sudo":
      return { label: "sudo 命令", summary: str(args.command) };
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
    case "browser_navigate": {
      const action = args.action === "back" ? "网页后退" : args.action === "forward" ? "网页前进" : args.action === "reload" ? "刷新网页" : null;
      return action ? { label: action, summary: "" } : { label: "打开网页", summary: str(args.url) };
    }
    case "browser_snapshot":
      return { label: "读取网页", summary: num(args.offset) > 0 ? `从第 ${num(args.offset)} 个字符起` : "当前页面" };
    case "browser_click":
      return { label: args.double ? "双击网页元素" : "点击网页元素", summary: pageElement(args) };
    case "browser_type":
      return { label: "网页输入", summary: `“${str(args.text, 60)}”${args.ref ? ` → ${pageElement(args)}` : ""}` };
    case "browser_select":
      return { label: "网页选择", summary: `“${str(args.value, 40)}”${args.ref ? ` → ${pageElement(args)}` : ""}` };
    case "browser_scroll":
      return {
        label: "滚动网页",
        summary: args.ref ? pageElement(args) : `${DIRECTIONS[String(args.direction ?? "down")] ?? args.direction} ${args.amount ?? 1} 屏`,
      };
    case "browser_press":
      return { label: "网页按键", summary: `${str(args.keys)}${args.target || args.ref ? ` → ${pageElement(args)}` : ""}` };
    case "browser_screenshot":
      return { label: "网页截图", summary: "查看网页" };
    case "browser_tabs": {
      const index = args.index === undefined ? null : num(args.index);
      const summary = args.action === "select" ? `切换到第 ${index ?? "?"} 个`
        : args.action === "new" ? "新建"
        : args.action === "close" ? (index ? `关闭第 ${index} 个` : "关闭当前")
        : "列出";
      return { label: "浏览器标签页", summary };
    }
    case "knowledge_load":
      return { label: "加载知识库", summary: str(args.kb) };
    case "knowledge_search": {
      const scope = [args.kb, args.dir].filter((part) => typeof part === "string" && part).join(" / ");
      const what = [args.query && `“${str(args.query, 40)}”`, args.type && `类型 ${str(args.type, 30)}`, args.tag && `标签 ${str(args.tag, 30)}`, args.filter]
        .filter(Boolean).join("，");
      return { label: what ? "搜索知识库" : "浏览知识库", summary: [scope, what].filter(Boolean).join("：") || "全部知识库" };
    }
    case "knowledge_read":
      return { label: "阅读知识", summary: `${str(args.kb, 30)} / ${str(args.concept, 60)}` };
    case "knowledge_compute": {
      const params = args.params && typeof args.params === "object"
        ? Object.entries(args.params as Record<string, unknown>).map(([name, value]) => `${name}=${typeof value === "string" ? value : JSON.stringify(value)}`).join("，")
        : "";
      return { label: "运行计算", summary: `${str(args.kb, 30)} / ${str(args.concept, 50)}${params ? `（${str(params, 60)}）` : ""}` };
    }
    case "sessions_list":
      return { label: "查看其他会话", summary: "其他标签页在做什么" };
    case "session_send":
      return { label: "给其他会话留言", summary: `${str(args.to, 30)}：${str(args.text, 60)}` };
    case "session_spawn":
      return { label: "开子会话", summary: `「${str(args.title, 40)}」${args.task ? `：${str(args.task, 60)}` : ""}` };
    case "session_wait":
      return { label: "等待子会话", summary: Array.isArray(args.ids) ? args.ids.map((id) => str(id, 20)).join("、") : "" };
    case "memory_save":
      return { label: args.id ? "修改记忆" : "记住", summary: str(args.title, 60) };
    case "memory_forget":
      return { label: "忘记", summary: `${str(args.id, 20)}${args.reason ? `：${str(args.reason, 50)}` : ""}` };
    case "memory_search":
      return { label: "查找记忆", summary: args.query ? `“${str(args.query, 50)}”` : "最近用过的" };
    case "session_search":
      return { label: "查找以前的会话", summary: `“${str(args.query, 50)}”` };
    case "session_read": {
      const where = typeof args.query === "string" && args.query ? `提到“${str(args.query, 30)}”处`
        : args.turn !== undefined ? `第 ${num(args.turn)} 轮起`
        : args.from === "start" ? "开头" : "结尾";
      return { label: "阅读以前的会话", summary: `${str(args.session, 13)} · ${where}` };
    }
    case "user_profile_read":
      return { label: "读取用户资料", summary: str(args.entry, 60) };
    case "user_profile_propose":
      return { label: args.replaces ? "提议修改用户资料" : "提议加入用户资料", summary: str(args.title || args.text, 60) };
    case "dream_suggest":
      return { label: args.kind === "skill" ? "建议创建技能" : "建议定时任务", summary: str(args.title, 60) };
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
