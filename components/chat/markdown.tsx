import type { Link, Parent, PhrasingContent, Root, RootContent } from "mdast";
import { useMemo } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

/** Marks a link the file-link plugin made: "#anywhere-file=<encoded path>" (a fragment survives URL sanitizing). */
const FILE_LINK = "#anywhere-file=";

/** File extensions worth linking in plain text (so "e.g." or "v1.2" stay text). */
const EXTENSIONS = [
  "md", "markdown", "txt", "csv", "tsv", "json", "jsonl", "yaml", "yml", "toml", "xml", "html", "css", "scss",
  "js", "mjs", "cjs", "ts", "tsx", "jsx", "vue", "svelte", "py", "ipynb", "rb", "go", "rs", "java", "kt", "swift",
  "c", "h", "cc", "cpp", "hpp", "cs", "php", "sh", "sql", "log", "ini", "cfg", "conf", "lock",
  "pdf", "png", "jpg", "jpeg", "gif", "webp", "svg", "docx", "xlsx", "pptx", "zip",
];
const NAME = "[\\w\\u3400-\\u9fff-][\\w\\u3400-\\u9fff.-]*";
/** A path to a file: optional "/", "./" or folders, a name, a known extension; not inside a word or URL. */
const PATH = new RegExp(
  `(?<![\\w/@.:\\u3400-\\u9fff-])((?:\\.{0,2}/)?(?:${NAME}/)*${NAME}\\.(?:${EXTENSIONS.join("|")}))(?![\\w/\\u3400-\\u9fff-]|\\.\\w)`,
  "gi",
);
const WHOLE_PATH = new RegExp(`^(?:~|\\.{0,2})?/?(?:${NAME}/)*${NAME}\\.\\w{1,10}$`, "u");

function safeDecode(url: string): string | null {
  try {
    return decodeURI(url);
  } catch {
    return null;
  }
}

/**
 * A remark plugin: file paths in text and inline code, and relative link
 * targets, become links marked FILE_LINK, when `canOpen` says the path is a
 * file the reader can open (e.g. in the group's workspace).
 */
function remarkFileLinks(canOpen: (path: string) => boolean) {
  const link = (path: string, children: PhrasingContent[]): Link => ({ type: "link", url: `${FILE_LINK}${encodeURIComponent(path)}`, children });
  const walk = (node: Parent) => {
    const next: RootContent[] = [];
    for (const child of node.children) {
      if (child.type === "link") {
        // A relative link target that is a file ("[报告](report.md)").
        const target = /^[a-z][a-z0-9+.-]*:|^#/i.test(child.url) ? null : safeDecode(child.url);
        if (target && canOpen(target)) child.url = `${FILE_LINK}${encodeURIComponent(target)}`;
        next.push(child);
      } else if (child.type === "inlineCode") {
        next.push(WHOLE_PATH.test(child.value.trim()) && canOpen(child.value.trim()) ? link(child.value.trim(), [child]) : child);
      } else if (child.type === "text") {
        let last = 0;
        for (const match of child.value.matchAll(PATH)) {
          const path = match[1];
          if (!canOpen(path)) continue;
          if (match.index > last) next.push({ type: "text", value: child.value.slice(last, match.index) });
          next.push(link(path, [{ type: "text", value: path }]));
          last = match.index + path.length;
        }
        if (last === 0) next.push(child);
        else if (last < child.value.length) next.push({ type: "text", value: child.value.slice(last) });
      } else {
        if ("children" in child) walk(child as Parent);
        next.push(child);
      }
    }
    node.children = next as Parent["children"];
  };
  return () => (tree: Root) => walk(tree);
}

/**
 * Renders assistant text. Raw HTML is not rendered (react-markdown default).
 * With `onOpenFile`, file paths it can open become links that call it.
 */
export function Markdown({ text, canOpenFile, onOpenFile }: {
  text: string;
  canOpenFile?: (path: string) => boolean;
  onOpenFile?: (path: string) => void;
}) {
  const plugins = useMemo(
    () => (canOpenFile && onOpenFile ? [remarkGfm, remarkFileLinks(canOpenFile)] : [remarkGfm]),
    [canOpenFile, onOpenFile],
  );
  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={plugins}
        components={{
          a: ({ href, children }) => {
            if (href?.startsWith(FILE_LINK) && onOpenFile) {
              const path = decodeURIComponent(href.slice(FILE_LINK.length));
              return (
                <button
                  type="button"
                  title={`在文件面板中打开 ${path}`}
                  onClick={() => onOpenFile(path)}
                  className="cursor-pointer text-sky-300 underline decoration-sky-300/40 underline-offset-2 hover:text-sky-200"
                >
                  {children}
                </button>
              );
            }
            return (
              <a href={href} target="_blank" rel="noreferrer">
                {children}
              </a>
            );
          },
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}
