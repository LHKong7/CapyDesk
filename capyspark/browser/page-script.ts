/**
 * The script CapySpark runs in a page, in an isolated world of its own
 * (Page.createIsolatedWorld): the page's scripts can't see or change it,
 * and it changes nothing in the DOM. It walks the composed tree (open
 * shadow roots, slots, same-origin iframes), skips what isn't shown, and
 * gives each interactive element a ref ("e12") kept in a WeakMap, so a ref
 * stays the same across snapshots of one document. Refs count up from the
 * number CapySpark passes in, so a ref of an earlier page never names an
 * element of a later one.
 *
 * Plain JavaScript in a string, not a TypeScript function: a bundler's
 * helpers (esbuild's __name) don't exist in the page.
 */

/** What the walker emits; snapshot.ts renders it as text. */
export type SnapshotToken =
  | { t: "text"; s: string; pre?: boolean }
  /** A block boundary: what follows starts a new line. */
  | { t: "br" }
  | { t: "heading"; level: number }
  | { t: "item"; depth: number; marker: string }
  /** Between two table cells of a row. */
  | { t: "cell" }
  | { t: "img"; alt: string }
  | { t: "frame"; name: string }
  | {
      t: "el";
      ref: string;
      role: string;
      name: string;
      value?: string;
      placeholder?: string;
      states?: string[];
      options?: string[];
      moreOptions?: number;
      href?: string;
    };

export interface RawSnapshot {
  title: string;
  url: string;
  tokens: SnapshotToken[];
  /** The next ref number. */
  next: number;
  /** The walk stopped at its element limit. */
  cut: boolean;
}

/** `(base) => api`: installs the library in the isolated world once and returns it. */
export const PAGE_LIBRARY = String.raw`(base) => {
  const g = globalThis;
  if (g.__capydesk) {
    g.__capydesk.raise(base);
    return g.__capydesk;
  }
  const refs = new Map();
  const ids = new WeakMap();
  let next = base;
  const MAX_ELEMENTS = 60000;
  const SKIP = new Set(["script", "style", "noscript", "template", "head", "meta", "link", "title", "base", "svg", "canvas", "object", "embed", "map", "audio", "source", "track", "param", "datalist", "math"]);
  const ROLES = new Set(["button", "link", "checkbox", "radio", "switch", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "combobox", "searchbox", "textbox", "slider", "spinbutton", "treeitem"]);
  const INTERACTIVE = "a[href],area[href],button,input:not([type=hidden]),select,textarea,summary,[contenteditable=''],[contenteditable=true],[role=button],[role=link],[role=checkbox],[role=radio],[role=switch],[role=tab],[role=menuitem],[role=option],[role=combobox],[role=textbox],[role=searchbox]";
  const TEXT_TYPES = new Set(["text", "search", "email", "url", "tel", "password", "number", "date", "datetime-local", "month", "week", "time", ""]);
  const SELECTABLE_TYPES = new Set(["text", "search", "url", "tel", "password", ""]);
  const DIRECT_TYPES = new Set(["date", "datetime-local", "month", "week", "time"]);

  const collapse = (text) => String(text || "").replace(/\s+/g, " ").trim();
  const cap = (text, max) => (text.length > max ? text.slice(0, max - 1) + "…" : text);

  function refOf(el) {
    let ref = ids.get(el);
    if (!ref) {
      ref = "e" + next++;
      ids.set(el, ref);
    }
    refs.set(ref, el);
    return ref;
  }

  function rootOf(el) {
    const root = el.getRootNode();
    return root && root.getElementById ? root : el.ownerDocument;
  }

  function roleOf(el) {
    const tag = el.localName;
    const explicit = (el.getAttribute("role") || "").trim().split(/\s+/)[0].toLowerCase();
    if (explicit && ROLES.has(explicit)) return explicit;
    switch (tag) {
      case "a":
      case "area":
        return el.hasAttribute("href") ? "link" : null;
      case "button":
        return "button";
      case "summary":
        return "button";
      case "select":
        return "select";
      case "textarea":
        return "textbox";
      case "input": {
        const type = (el.getAttribute("type") || "text").toLowerCase();
        if (type === "hidden") return null;
        if (type === "button" || type === "submit" || type === "reset" || type === "image") return "button";
        if (type === "checkbox") return "checkbox";
        if (type === "radio") return "radio";
        if (type === "range") return "slider";
        if (type === "file") return "file";
        if (type === "color") return "color";
        return "textbox";
      }
    }
    if (el.isContentEditable && !(el.parentElement && el.parentElement.isContentEditable)) return "textbox";
    return null;
  }

  function textOfIds(el, attr) {
    const list = (el.getAttribute(attr) || "").split(/\s+/).filter(Boolean);
    const root = rootOf(el);
    return collapse(list.map((id) => {
      const target = root.getElementById(id) || el.ownerDocument.getElementById(id);
      return target ? target.textContent : "";
    }).join(" "));
  }

  function innerName(el) {
    let text = collapse(el.innerText !== undefined ? el.innerText : el.textContent);
    if (!text) {
      const img = el.querySelector("img[alt]");
      if (img) text = collapse(img.getAttribute("alt"));
    }
    if (!text) {
      const labelled = el.querySelector("[aria-label]");
      if (labelled) text = collapse(labelled.getAttribute("aria-label"));
    }
    if (!text) {
      const title = el.querySelector("svg title");
      if (title) text = collapse(title.textContent);
    }
    return text;
  }

  function nameOf(el, role) {
    let name = el.hasAttribute("aria-labelledby") ? textOfIds(el, "aria-labelledby") : "";
    if (!name) name = collapse(el.getAttribute("aria-label"));
    const tag = el.localName;
    const control = tag === "input" || tag === "select" || tag === "textarea";
    if (!name && control && el.labels && el.labels.length) {
      name = collapse([...el.labels].map((label) => {
        const copy = label.cloneNode(true);
        copy.querySelectorAll("input,select,textarea").forEach((inner) => inner.remove());
        return copy.textContent;
      }).join(" "));
    }
    if (!name && tag === "input") {
      const type = (el.getAttribute("type") || "").toLowerCase();
      if (type === "submit" || type === "reset" || type === "button") name = collapse(el.value) || (type === "submit" ? "Submit" : type === "reset" ? "Reset" : "");
      if (type === "image") name = collapse(el.getAttribute("alt"));
    }
    if (!name && !control && role !== "textbox") name = innerName(el);
    if (!name) name = collapse(el.getAttribute("title"));
    return cap(name, 150);
  }

  function statesOf(el, role) {
    const states = [];
    if (el.disabled || el.getAttribute("aria-disabled") === "true") states.push("disabled");
    if (role === "checkbox" || role === "radio" || role === "switch" || role === "menuitemcheckbox" || role === "menuitemradio") {
      const aria = el.getAttribute("aria-checked");
      const checked = el.localName === "input" ? el.checked : aria === "true";
      states.push(aria === "mixed" || el.indeterminate ? "mixed" : checked ? "checked" : "unchecked");
    }
    const expanded = el.getAttribute("aria-expanded");
    if (expanded === "true") states.push("expanded");
    else if (expanded === "false") states.push("collapsed");
    if (el.localName === "summary" && el.parentElement && el.parentElement.localName === "details") states.push(el.parentElement.open ? "expanded" : "collapsed");
    if (el.getAttribute("aria-selected") === "true") states.push("selected");
    if (el.getAttribute("aria-pressed") === "true") states.push("pressed");
    if (el.getAttribute("aria-current") && el.getAttribute("aria-current") !== "false") states.push("current");
    if (el.readOnly && role === "textbox") states.push("read-only");
    if (el.required) states.push("required");
    return states;
  }

  function elementToken(el, role, links) {
    const token = { t: "el", ref: refOf(el), role, name: nameOf(el, role) };
    const states = statesOf(el, role);
    if (states.length) token.states = states;
    if (role === "link" && links && el.href) token.href = String(el.href);
    if (role === "textbox" || role === "searchbox" || role === "combobox" || role === "spinbutton" || role === "slider") {
      let value = "";
      if ("value" in el && el.localName !== "button") value = String(el.value || "");
      else if (el.isContentEditable) value = collapse(el.innerText);
      else value = el.getAttribute("aria-valuetext") || el.getAttribute("aria-valuenow") || "";
      if (value) token.value = el.type === "password" ? "•".repeat(Math.min(value.length, 8)) : cap(value.replace(/\s+/g, " "), 300);
      const placeholder = collapse(el.getAttribute("placeholder") || el.getAttribute("aria-placeholder"));
      if (!value && placeholder && placeholder !== token.name) token.placeholder = cap(placeholder, 100);
    }
    if (role === "select") {
      const options = [...el.options];
      const selected = options.filter((option) => option.selected).map((option) => collapse(option.label || option.text));
      if (selected.length) token.value = cap(selected.join(", "), 200);
      token.options = options.slice(0, 20).map((option) => cap(collapse(option.label || option.text) || option.value, 60));
      if (options.length > 20) token.moreOptions = options.length - 20;
    }
    if (role === "file") token.states = (token.states || []).concat("uploads not supported");
    return token;
  }

  function hasInteractiveInside(el) {
    try {
      return Boolean(el.querySelector(INTERACTIVE));
    } catch (e) {
      return false;
    }
  }

  function snapshot(options) {
    const links = Boolean(options && options.links);
    for (const [ref, el] of refs) if (!el.isConnected) refs.delete(ref);
    const tokens = [];
    let count = 0;
    let cut = false;
    const push = (token) => tokens.push(token);

    function walkChildren(parent, ctx) {
      if (parent.localName === "slot") {
        const assigned = parent.assignedNodes({ flatten: true });
        const nodes = assigned.length ? assigned : [...parent.childNodes];
        for (const node of nodes) walk(node, ctx);
        return;
      }
      const host = parent.shadowRoot;
      const nodes = host ? host.childNodes : parent.childNodes;
      for (const node of nodes) walk(node, ctx);
    }

    function walk(node, ctx) {
      if (cut) return;
      if (node.nodeType === 3) {
        // A label's words are its control's name, shown with the control.
        if (ctx.label) return;
        const pre = ctx.pre;
        const s = pre ? node.data : node.data.replace(/\s+/g, " ");
        if (s) push(pre ? { t: "text", s, pre: true } : { t: "text", s });
        return;
      }
      if (node.nodeType === 11) {
        for (const child of node.childNodes) walk(child, ctx);
        return;
      }
      if (node.nodeType !== 1) return;
      const el = node;
      const tag = el.localName;
      if (SKIP.has(tag)) return;
      if (++count > MAX_ELEMENTS) {
        cut = true;
        return;
      }
      if (el.getAttribute("aria-hidden") === "true") return;
      const style = el.ownerDocument.defaultView.getComputedStyle(el);
      const display = style.display;
      if (display === "none") return;
      if (style.visibility === "hidden" || style.visibility === "collapse") return;
      if (style.contentVisibility === "hidden") return;
      if (tag === "br") {
        push({ t: "br" });
        return;
      }
      const overflowHidden = style.overflowX !== "visible" || style.overflowY !== "visible";
      if (overflowHidden && display !== "contents") {
        const rect = el.getBoundingClientRect();
        if (rect.width < 1 || rect.height < 1) return;
      }
      const block = display !== "contents" && !display.startsWith("inline") && display !== "table-cell" && display !== "ruby-text";
      const cell = display === "table-cell" || tag === "td" || tag === "th";

      if (tag === "iframe" || tag === "frame") {
        let doc = null;
        try {
          doc = el.contentDocument;
        } catch (e) {
          doc = null;
        }
        if (doc && doc.documentElement) {
          push({ t: "br" });
          walk(doc.body || doc.documentElement, { pre: false, list: 0, label: false });
          push({ t: "br" });
        } else {
          let where = el.getAttribute("title") || "";
          if (!where) {
            try {
              where = new URL(el.src).host;
            } catch (e) {
              where = "";
            }
          }
          push({ t: "frame", name: cap(collapse(where), 80) });
        }
        return;
      }

      if (tag === "img") {
        const alt = collapse(el.getAttribute("alt"));
        if (alt && !ctx.label) push({ t: "img", alt: cap(alt, 100) });
        return;
      }

      let label = ctx.label;
      if (tag === "label" && el.control && el.control !== el) {
        const control = el.control;
        const shown = control.checkVisibility({ visibilityProperty: true, opacityProperty: true })
          && [...control.getClientRects()].some((rect) => rect.width * rect.height >= 16);
        if (!shown) {
          // A styled checkbox or radio button: its input is hidden and the label is what gets clicked.
          const role = roleOf(control);
          if (role) {
            const token = elementToken(control, role, links);
            ids.set(el, token.ref);
            refs.set(token.ref, el);
            if (block) push({ t: "br" });
            push(token);
            if (block) push({ t: "br" });
            return;
          }
        } else if (!control.hasAttribute("aria-label") && !control.hasAttribute("aria-labelledby")) {
          label = true;
        }
      }

      let role = roleOf(el);
      if (!role && tag !== "body" && tag !== "html") {
        // Elements that only a click handler and a pointer cursor say are clickable.
        const parent = el.parentElement;
        const pointer = style.cursor === "pointer" && !(parent && el.ownerDocument.defaultView.getComputedStyle(parent).cursor === "pointer");
        if ((pointer || el.hasAttribute("onclick")) && !hasInteractiveInside(el)) {
          const text = collapse(el.innerText);
          if (text || el.getAttribute("aria-label") || el.getAttribute("title")) role = "clickable";
        }
      }
      if (block) push({ t: "br" });
      if (cell) push({ t: "cell" });
      const heading = /^h[1-6]$/.test(tag) ? Number(tag[1]) : el.getAttribute("role") === "heading" ? Number(el.getAttribute("aria-level")) || 2 : 0;
      if (heading && block) push({ t: "heading", level: heading });
      let list = ctx.list;
      if (tag === "ul" || tag === "ol" || tag === "menu") list += 1;
      if (tag === "li" || display === "list-item") {
        const parent = el.parentElement;
        let marker = "-";
        if (parent && parent.localName === "ol") {
          const items = [...parent.children].filter((child) => child.localName === "li");
          const start = Number(parent.getAttribute("start")) || 1;
          marker = start + items.indexOf(el) + ".";
        }
        push({ t: "item", depth: Math.max(0, ctx.list - 1), marker });
      }

      if (role) {
        push(elementToken(el, role, links));
        // A link or button around other controls (a card): its controls follow.
        const container = role !== "select" && role !== "textbox" && hasInteractiveInside(el);
        if (!container) {
          if (block) push({ t: "br" });
          return;
        }
        push({ t: "br" });
      }
      const pre = ctx.pre || style.whiteSpace.startsWith("pre") || style.whiteSpace === "break-spaces";
      walkChildren(el, { pre, list, label });
      if (block) push({ t: "br" });
    }

    const doc = document;
    walk(doc.body || doc.documentElement, { pre: false, list: 0, label: false });
    return { title: doc.title, url: location.href, tokens, next, cut };
  }

  function lookup(ref) {
    const el = refs.get(ref);
    if (!el) return { error: "unknown" };
    if (!el.isConnected) {
      refs.delete(ref);
      return { error: "detached" };
    }
    return { el };
  }

  function describe(el) {
    const role = roleOf(el) || (el.localName === "label" ? "label" : el.localName);
    const name = nameOf(el, role);
    let text = role + (name ? " " + JSON.stringify(name) : "");
    if (role === "link" && el.href) text += " (" + cap(String(el.href), 200) + ")";
    const states = statesOf(el, role).filter((state) => state === "disabled");
    if (states.length) text += " (" + states.join(", ") + ")";
    return text;
  }

  function composedContains(outer, inner) {
    for (let node = inner; node; node = node.parentNode || (node.nodeType === 11 ? node.host : null)) if (node === outer) return true;
    return false;
  }

  function deepHit(doc, x, y) {
    let hit = doc.elementFromPoint(x, y);
    while (hit && hit.shadowRoot) {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    return hit;
  }

  function frameOffset(el) {
    let x = 0;
    let y = 0;
    let win = el.ownerDocument.defaultView;
    while (win && win.frameElement) {
      const frame = win.frameElement;
      const rect = frame.getBoundingClientRect();
      const style = frame.ownerDocument.defaultView.getComputedStyle(frame);
      x += rect.left + frame.clientLeft + (parseFloat(style.paddingLeft) || 0);
      y += rect.top + frame.clientTop + (parseFloat(style.paddingTop) || 0);
      win = frame.ownerDocument.defaultView;
    }
    return { x, y };
  }

  /** Where to click an element, in the top page's viewport; or why not. */
  function clickPoint(ref) {
    const found = lookup(ref);
    if (found.error) return found;
    const el = found.el;
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    const rects = [...el.getClientRects()].filter((rect) => rect.width >= 1 && rect.height >= 1);
    const label = !rects.length && el.labels && el.labels.length ? el.labels[0] : null;
    if (label) {
      label.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      rects.push(...[...label.getClientRects()].filter((rect) => rect.width >= 1 && rect.height >= 1));
    }
    const target = label || el;
    if (!rects.length) return { script: true, target: describe(el) };
    const rect = rects[0];
    const local = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    const offset = frameOffset(el);
    const point = { x: local.x + offset.x, y: local.y + offset.y };
    if (point.x < 0 || point.y < 0 || point.x >= innerWidth || point.y >= innerHeight) return { script: true, target: describe(el) };
    const hit = deepHit(el.ownerDocument, local.x, local.y);
    const ok = !hit || hit === target || composedContains(target, hit) || composedContains(hit, target) && hit.localName === "label"
      || (hit.localName === "label" && hit.control === el) || (el.localName === "label" && el.control === hit);
    if (!ok) {
      const inside = hit.closest ? hit.closest(INTERACTIVE) : null;
      return { covered: describe(inside || hit), coveredRef: inside && ids.get(inside) || undefined, target: describe(el) };
    }
    return { x: point.x, y: point.y, target: describe(el) };
  }

  function scriptClick(ref) {
    const found = lookup(ref);
    if (found.error) return found;
    found.el.click();
    return { ok: true };
  }

  function focus(ref) {
    const found = lookup(ref);
    if (found.error) return found;
    found.el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    found.el.focus();
    return { ok: true, target: describe(found.el) };
  }

  /** Focus a text field and select what it holds (to be replaced), or put the caret at its end. */
  function prepareType(ref, clear) {
    const found = lookup(ref);
    if (found.error) return found;
    const el = found.el;
    const tag = el.localName;
    const type = (el.getAttribute("type") || "text").toLowerCase();
    const field = tag === "textarea" || (tag === "input" && TEXT_TYPES.has(type));
    if (!field && !el.isContentEditable) return { error: "not-editable", target: describe(el) };
    if (el.disabled) return { error: "disabled", target: describe(el) };
    if (el.readOnly) return { error: "readonly", target: describe(el) };
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    el.focus();
    const doc = el.ownerDocument;
    // Date and time fields take their value whole, not typed characters.
    if (tag === "input" && DIRECT_TYPES.has(type)) return { ok: true, direct: true, target: describe(el), password: false };
    if (field) {
      const selectable = tag === "textarea" || SELECTABLE_TYPES.has(type);
      if (selectable) {
        if (clear) el.select();
        else el.setSelectionRange(el.value.length, el.value.length);
      } else if (clear && el.value) {
        el.value = "";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      }
    } else {
      const range = doc.createRange();
      range.selectNodeContents(el);
      if (!clear) range.collapse(false);
      const selection = doc.defaultView.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    }
    const active = doc.activeElement;
    return { ok: true, focused: active === el || composedContains(el, active), target: describe(el), password: type === "password" };
  }

  /** Set a field's value whole (date and time fields), as a change by the user would. */
  function setValue(ref, value) {
    const found = lookup(ref);
    if (found.error) return found;
    const el = found.el;
    el.value = String(value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: true, value: el.value };
  }

  function valueOf(ref) {
    const found = lookup(ref);
    if (found.error) return found;
    const el = found.el;
    const value = "value" in el && el.localName !== "button" ? String(el.value) : collapse(el.innerText);
    return { value: el.type === "password" ? null : cap(value, 500) };
  }

  function selectOption(ref, wanted) {
    const found = lookup(ref);
    if (found.error) return found;
    const el = found.el;
    if (el.localName !== "select") return { error: "not-select", target: describe(el) };
    if (el.disabled) return { error: "disabled", target: describe(el) };
    const options = [...el.options];
    const label = (option) => collapse(option.label || option.text);
    const want = String(wanted);
    const lower = collapse(want).toLowerCase();
    const option = options.find((o) => o.value === want) || options.find((o) => label(o) === collapse(want))
      || options.find((o) => label(o).toLowerCase() === lower) || options.find((o) => label(o).toLowerCase().includes(lower));
    if (!option) return { error: "no-option", options: options.slice(0, 40).map(label), target: describe(el) };
    if (option.disabled) return { error: "option-disabled", target: describe(el) };
    el.focus();
    if (el.multiple) for (const other of options) other.selected = other === option;
    el.value = option.value;
    option.selected = true;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: true, selected: label(option), target: describe(el) };
  }

  function scrollTo(ref) {
    const found = lookup(ref);
    if (found.error) return found;
    found.el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
    return { ok: true, target: describe(found.el) };
  }

  function describeRef(ref) {
    const found = lookup(ref);
    if (found.error) return found;
    return { target: describe(found.el) };
  }

  function describeFocused() {
    let el = document.activeElement;
    while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
    while (el && (el.localName === "iframe" || el.localName === "frame")) {
      try {
        const inner = el.contentDocument && el.contentDocument.activeElement;
        if (!inner) break;
        el = inner;
      } catch (e) {
        break;
      }
    }
    if (!el || el === document.body || el === document.documentElement) return { target: null };
    return { target: describe(el), ref: ids.get(el) || null };
  }

  function scrollState() {
    const root = document.scrollingElement || document.documentElement;
    return { y: Math.round(root.scrollTop), height: Math.round(root.scrollHeight), viewport: innerHeight, x: Math.round(root.scrollLeft), width: Math.round(root.scrollWidth) };
  }

  function hasText(text) {
    const body = document.body || document.documentElement;
    return Boolean(body && (body.innerText || "").includes(text));
  }

  const api = {
    raise(value) {
      if (value > next) next = value;
    },
    snapshot, clickPoint, scriptClick, focus, prepareType, setValue, valueOf, selectOption, scrollTo, describeRef, describeFocused, scrollState, hasText,
  };
  g.__capydesk = api;
  return api;
}`;
