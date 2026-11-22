/**
 * Split a stream of text chunks into lines (a trailing "\r" dropped). Each
 * chunk is searched once and an unfinished line is kept in pieces, so a
 * long line (a whole conversation's context, screenshots included) costs
 * linear time, not a rescan of everything buffered on every chunk.
 * Dependency-free: CapySpark's processes and the server both use it.
 */
export function lineSplitter(onLine: (line: string) => void): (chunk: string) => void {
  let pending: string[] = [];
  return (chunk) => {
    let start = 0;
    for (let newline = chunk.indexOf("\n"); newline !== -1; newline = chunk.indexOf("\n", start)) {
      pending.push(chunk.slice(start, newline));
      const line = pending.length === 1 ? pending[0] : pending.join("");
      pending = [];
      start = newline + 1;
      onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
    }
    if (start < chunk.length) pending.push(chunk.slice(start));
  };
}
