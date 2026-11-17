import fs from "node:fs";

// Desktop logs can grow for weeks. Reading the last few lines must not load
// the entire file (or an arbitrarily long final line) into the server's heap.
export const MAX_LOG_TAIL_BYTES = 256 * 1024;

export function tailFile(file: string, lines: number): string {
  if (!Number.isFinite(lines) || lines < 1) return "";
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - MAX_LOG_TAIL_BYTES);
    const buffer = Buffer.alloc(Math.min(size, MAX_LOG_TAIL_BYTES));
    let read = 0;
    while (read < buffer.length) {
      const n = fs.readSync(fd, buffer, read, buffer.length - read, start + read);
      if (!n) break; // The log may have been truncated while it was open.
      read += n;
    }
    let offset = 0;
    // The byte boundary may fall inside a UTF-8 character.
    if (start > 0) {
      while (offset < read && (buffer[offset] & 0xc0) === 0x80) offset++;
    }
    const text = buffer.subarray(offset, read).toString("utf8").trimEnd();
    const count = Math.floor(lines);
    const entries = text.split("\n");
    if (start > 0 && entries.length <= count) {
      // Keep even an oversized last line useful, but make the truncation clear.
      return `[earlier log output omitted]\n${text}`;
    }
    return entries.slice(-count).join("\n");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
