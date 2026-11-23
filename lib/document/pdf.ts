/**
 * PDF text, through poppler's pdftotext and pdfinfo (Ubuntu: poppler-utils,
 * installed by scripts/install-ubuntu-deps.sh). PDFs are read, not edited.
 */
import { execFile } from "node:child_process";

const TIMEOUT_MS = 60_000;
const MAX_OUTPUT = 32 * 1024 * 1024;

export const PDF_TOOLS_MISSING =
  "Reading PDF text needs pdftotext (the Ubuntu package poppler-utils), which is not installed on this machine. Ask the user to install it, or open the PDF on the desktop and read it from screenshots.";

function run(command: string, args: string[], signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: TIMEOUT_MS, maxBuffer: MAX_OUTPUT, encoding: "utf8", signal }, (error, stdout, stderr) => {
      if (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") reject(new Error(PDF_TOOLS_MISSING));
        else if (signal?.aborted) reject(new Error("Operation aborted"));
        else reject(new Error(`${command} failed: ${(stderr || error.message).trim().split("\n")[0]}`));
        return;
      }
      resolve(stdout);
    });
  });
}

export async function pdfPageCount(file: string, signal?: AbortSignal): Promise<number> {
  const info = await run("pdfinfo", [file], signal);
  const match = /^Pages:\s+(\d+)/m.exec(info);
  return match ? Number(match[1]) : 0;
}

/** The text of pages `first`…`last` (1-based), each headed by its number. */
export async function pdfText(file: string, first: number, last: number, signal?: AbortSignal): Promise<string> {
  const text = await run("pdftotext", ["-layout", "-enc", "UTF-8", "-f", String(first), "-l", String(last), file, "-"], signal);
  return text.split("\f").slice(0, last - first + 1)
    .map((page, index) => `--- Page ${first + index} ---\n${page.replace(/[ \t]+$/gm, "").trim()}`)
    .join("\n\n");
}
