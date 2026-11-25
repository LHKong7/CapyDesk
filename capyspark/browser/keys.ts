/**
 * Key names for browser_press ("Enter", "ctrl+a", "shift+Tab", …) as CDP
 * key events (Input.dispatchKeyEvent). Names follow press_keys where they
 * can (Return, Escape, Up, …) and the DOM's key names (ArrowUp, PageDown).
 */

export interface KeyDefinition {
  key: string;
  code: string;
  keyCode: number;
  /** What typing it inserts, if anything. */
  text?: string;
}

export interface KeyChord {
  /** CDP modifier bits: Alt 1, Ctrl 2, Meta 4, Shift 8. */
  modifiers: number;
  /** The modifier keys, in the order they are pressed. */
  held: KeyDefinition[];
  key: KeyDefinition;
}

const MODIFIERS: Record<string, { bit: number; key: KeyDefinition }> = {
  alt: { bit: 1, key: { key: "Alt", code: "AltLeft", keyCode: 18 } },
  ctrl: { bit: 2, key: { key: "Control", code: "ControlLeft", keyCode: 17 } },
  meta: { bit: 4, key: { key: "Meta", code: "MetaLeft", keyCode: 91 } },
  shift: { bit: 8, key: { key: "Shift", code: "ShiftLeft", keyCode: 16 } },
};

const MODIFIER_ALIASES: Record<string, keyof typeof MODIFIERS> = {
  alt: "alt", option: "alt",
  ctrl: "ctrl", control: "ctrl",
  meta: "meta", cmd: "meta", command: "meta", super: "meta", win: "meta",
  shift: "shift",
};

const NAMED: Record<string, KeyDefinition> = {
  enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  tab: { key: "Tab", code: "Tab", keyCode: 9 },
  escape: { key: "Escape", code: "Escape", keyCode: 27 },
  backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  delete: { key: "Delete", code: "Delete", keyCode: 46 },
  insert: { key: "Insert", code: "Insert", keyCode: 45 },
  space: { key: " ", code: "Space", keyCode: 32, text: " " },
  arrowup: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  home: { key: "Home", code: "Home", keyCode: 36 },
  end: { key: "End", code: "End", keyCode: 35 },
  pageup: { key: "PageUp", code: "PageUp", keyCode: 33 },
  pagedown: { key: "PageDown", code: "PageDown", keyCode: 34 },
};

const ALIASES: Record<string, string> = {
  return: "enter", esc: "escape", del: "delete", up: "arrowup", down: "arrowdown", left: "arrowleft", right: "arrowright",
  pgup: "pageup", pgdn: "pagedown", page_up: "pageup", page_down: "pagedown", prior: "pageup", next: "pagedown",
};

const PUNCTUATION: Record<string, [string, number]> = {
  "-": ["Minus", 189], "=": ["Equal", 187], ",": ["Comma", 188], ".": ["Period", 190], "/": ["Slash", 191],
  ";": ["Semicolon", 186], "'": ["Quote", 222], "[": ["BracketLeft", 219], "]": ["BracketRight", 221],
  "\\": ["Backslash", 220], "`": ["Backquote", 192],
};

function keyDefinition(name: string): KeyDefinition | null {
  const lower = name.toLowerCase();
  const named = NAMED[ALIASES[lower] ?? lower];
  if (named) return named;
  const f = /^f([1-9]|1[0-2])$/.exec(lower);
  if (f) return { key: `F${f[1]}`, code: `F${f[1]}`, keyCode: 111 + Number(f[1]) };
  if (name === "plus") return { key: "+", code: "Equal", keyCode: 187, text: "+" };
  if ([...name].length !== 1) return null;
  if (/^[a-z]$/i.test(name)) return { key: lower, code: `Key${lower.toUpperCase()}`, keyCode: lower.toUpperCase().charCodeAt(0), text: lower };
  if (/^[0-9]$/.test(name)) return { key: name, code: `Digit${name}`, keyCode: name.charCodeAt(0), text: name };
  const punctuation = PUNCTUATION[name];
  if (punctuation) return { key: name, code: punctuation[0], keyCode: punctuation[1], text: name };
  return null;
}

/** Parse "ctrl+a Tab shift+Tab Enter" into chords; throws on an unknown key. */
export function parseKeys(keys: string): KeyChord[] {
  const chords = keys.trim().split(/\s+/).filter(Boolean).map((chord) => {
    const parts = chord.split("+");
    // "ctrl++" means ctrl and the plus key.
    if (chord.endsWith("++")) parts.splice(parts.length - 2, 2, "plus");
    const name = parts.pop() ?? "";
    let modifiers = 0;
    const held: KeyDefinition[] = [];
    for (const part of parts) {
      const modifier = MODIFIER_ALIASES[part.toLowerCase()];
      if (!modifier) throw new Error(`Unknown modifier "${part}" in "${chord}". Use ctrl, shift, alt or meta.`);
      if (modifiers & MODIFIERS[modifier].bit) continue;
      modifiers |= MODIFIERS[modifier].bit;
      held.push(MODIFIERS[modifier].key);
    }
    const key = keyDefinition(name);
    if (!key) throw new Error(`Unknown key "${name}". Use names like Enter, Tab, Escape, Backspace, ArrowDown, PageDown, F5, a letter or a digit, with modifiers like ctrl+a.`);
    let definition = key;
    if (modifiers & MODIFIERS.shift.bit && key.text && /^[a-z]$/.test(key.text)) {
      definition = { ...key, key: key.key.toUpperCase(), text: key.text.toUpperCase() };
    }
    // A shortcut types nothing.
    if (modifiers & (MODIFIERS.ctrl.bit | MODIFIERS.alt.bit | MODIFIERS.meta.bit)) definition = { ...definition, text: undefined };
    return { modifiers, held, key: definition };
  });
  if (!chords.length) throw new Error("No keys given.");
  return chords;
}

/** The editing command a shortcut stands for, for macOS, where Chrome needs it spelled out. */
export function editingCommand(chord: KeyChord): string | undefined {
  const ctrlOrMeta = chord.modifiers & (MODIFIERS.ctrl.bit | MODIFIERS.meta.bit);
  if (!ctrlOrMeta) return undefined;
  const shift = Boolean(chord.modifiers & MODIFIERS.shift.bit);
  switch (chord.key.code) {
    case "KeyA": return "selectAll";
    case "KeyC": return "copy";
    case "KeyX": return "cut";
    case "KeyV": return "paste";
    case "KeyZ": return shift ? "redo" : "undo";
    case "KeyY": return "redo";
    default: return undefined;
  }
}

/** The CDP modifier bit a held modifier key sets. */
export function modifierBit(key: KeyDefinition): number {
  return Object.values(MODIFIERS).find((modifier) => modifier.key.code === key.code)?.bit ?? 0;
}
