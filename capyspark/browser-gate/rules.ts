/**
 * What the browser gate passes from its client to Chrome
 * (docs/browser-gate-design.md, "规则"). Pure: files are reached through
 * `RuleContext.localFile`.
 *
 * Chrome runs outside the agent's sandbox, as the server's user. A CDP call
 * that makes it open a local URL or read or write a file would get around
 * the agent's workspace boundary, so those calls are refused or have their
 * arguments checked (and rewritten: a URL as it was checked, a path as
 * Chrome finds it). Everything else in the allowed domains passes as it is.
 */
import { checkUrl } from "../browser/policy";

type Json = Record<string, unknown>;

/** Domains a client may use: the list of the browser service's phase 2 (docs/browser-service-design.md). */
export const ALLOWED_DOMAINS: ReadonlySet<string> = new Set([
  "Page",
  "Runtime",
  "DOM",
  "DOMSnapshot",
  "CSS",
  "Input",
  "Accessibility",
  "Emulation",
  "Log",
  "Network",
  "Fetch",
  "Target",
]);

/** Single methods allowed outside those domains. */
export const ALLOWED_METHODS: ReadonlySet<string> = new Set(["Browser.getVersion"]);

/** Methods of the allowed domains that are refused, with the reason the client is given. */
export const DENIED_METHODS: Readonly<Record<string, string>> = {
  "Page.setDownloadBehavior": "downloads go to the folder the gate sets",
  "Page.handleFileChooser": "set files with DOM.setFileInputFiles",
  "Network.loadNetworkResource": "it can load local files",
  "Network.getAllCookies": "it reads the cookies of every site",
  "Target.exposeDevToolsProtocol": "it would hand the protocol to page scripts",
  // Its message would reach the browser unchecked.
  "Target.sendMessageToTarget": "use flat sessions (Target.attachToTarget with flatten: true)",
  "Target.createBrowserContext": "the gate keeps a single browser profile",
  "Target.openDevTools": "not available through the gate",
  "Target.setRemoteLocations": "not available through the gate",
};

/** Methods whose `url` is checked like browser_navigate's and replaced by the checked one. */
const URL_METHODS: Readonly<Record<string, { required: boolean; emptyIsBlank?: boolean }>> = {
  "Page.navigate": { required: true },
  // Chrome opens about:blank for an empty url.
  "Target.createTarget": { required: true, emptyIsBlank: true },
  "Fetch.continueRequest": { required: false },
  "Network.continueInterceptedRequest": { required: false },
};

export type FileVerdict = { ok: true; path: string } | { ok: false; reason: string };

export interface RuleContext {
  /** CapyDesk's own port: its web interface is refused, as in browser_navigate. */
  capyDeskPort: number | null;
  /** Where a file the client names (a path as the agent sees it) is for Chrome, or why Chrome may not read it. */
  localFile(agentPath: string): FileVerdict;
}

/** `params`: the request's parameters to send instead (they were rewritten). */
export type Verdict = { allow: true; params?: Json } | { allow: false; reason: string };

const METHOD = /^[A-Za-z]+\.[A-Za-z]+$/;

const deny = (reason: string): Verdict => ({ allow: false, reason });

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

export function checkRequest(method: string, params: Json | undefined, context: RuleContext): Verdict {
  if (!METHOD.test(method)) return deny("that is not a protocol method");
  const domain = method.slice(0, method.indexOf("."));
  if (!ALLOWED_DOMAINS.has(domain) && !ALLOWED_METHODS.has(method)) return deny(`the ${domain} domain is not available through the gate`);
  const denied = DENIED_METHODS[method];
  if (denied) return deny(denied);
  const urlRule = URL_METHODS[method];
  if (urlRule) return checkUrlParam(params, urlRule, context);
  if (method === "DOM.setFileInputFiles") {
    const files = localFiles(params?.files, context);
    return files.ok ? { allow: true, params: { ...params, files: files.files } } : deny(files.reason);
  }
  if (method === "Input.dispatchDragEvent" && isObject(params?.data) && params.data.files !== undefined) {
    const files = localFiles(params.data.files, context);
    return files.ok ? { allow: true, params: { ...params, data: { ...params.data, files: files.files } } } : deny(files.reason);
  }
  return { allow: true };
}

function checkUrlParam(params: Json | undefined, rule: { required: boolean; emptyIsBlank?: boolean }, context: RuleContext): Verdict {
  const value = params?.url;
  if (value === undefined) return rule.required ? deny("url is missing") : { allow: true };
  if (typeof value !== "string") return deny("url must be a string");
  if (rule.emptyIsBlank && value.trim() === "") return { allow: true, params: { ...params, url: "about:blank" } };
  const verdict = checkUrl(value, { capyDeskPort: context.capyDeskPort });
  if (!verdict.ok) return deny(verdict.reason);
  // The checked form, never the original: Chrome drops tabs and newlines from a URL ("fil\te:" is "file:").
  return { allow: true, params: { ...params, url: verdict.url } };
}

function localFiles(list: unknown, context: RuleContext): { ok: true; files: string[] } | { ok: false; reason: string } {
  if (!Array.isArray(list) || !list.every((item) => typeof item === "string")) return { ok: false, reason: "files must be a list of paths" };
  const files: string[] = [];
  for (const item of list as string[]) {
    const verdict = context.localFile(item);
    if (!verdict.ok) return verdict;
    files.push(verdict.path);
  }
  return { ok: true, files };
}
