/**
 * A small, strict ZIP reader for uploaded skills and Office documents
 * (lib/document/), and the writer documents are saved with. Supports
 * stored and deflated entries; rejects ZIP64, encryption, symlinks,
 * absolute or `..` paths, and archives over the size and count limits.
 * No Next or React: CapySpark's document tools use it too.
 */
import { crc32, deflateRawSync, inflateRawSync } from "node:zlib";

export interface ZipEntry {
  /** Normalized relative path with "/" separators; directories end without "/". */
  path: string;
  data: Buffer;
}

export interface ZipLimits {
  maxEntries: number;
  /** Total uncompressed bytes. */
  maxBytes: number;
}

export const DEFAULT_ZIP_LIMITS: ZipLimits = { maxEntries: 500, maxBytes: 20 * 1024 * 1024 };

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

function fail(message: string): never {
  throw new Error(`压缩包无效：${message}`);
}

/** A safe relative path, or throws. */
export function safeRelativePath(name: string): string {
  const path = name.replace(/\\/g, "/");
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) fail(`不能包含绝对路径（${name}）`);
  const parts = path.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.some((part) => part === "..")) fail(`不能包含“..”（${name}）`);
  if (parts.some((part) => [...part].some((char) => char.charCodeAt(0) < 32))) fail("文件名不能包含控制字符");
  return parts.join("/");
}

export function readZip(buffer: Buffer, limits: ZipLimits = DEFAULT_ZIP_LIMITS): ZipEntry[] {
  // The end-of-central-directory record is within the last 64 KiB + 22 bytes.
  let eocd = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65_557); i--) {
    if (buffer.readUInt32LE(i) === EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) fail("找不到目录");
  const count = buffer.readUInt16LE(eocd + 10);
  const centralSize = buffer.readUInt32LE(eocd + 12);
  const centralOffset = buffer.readUInt32LE(eocd + 16);
  if (count === 0xffff || centralOffset === 0xffffffff) fail("不支持 ZIP64");
  if (count > limits.maxEntries) fail(`文件太多（最多 ${limits.maxEntries} 个）`);
  if (centralOffset + centralSize > eocd) fail("目录位置不对");

  const entries: ZipEntry[] = [];
  let total = 0;
  let offset = centralOffset;
  for (let n = 0; n < count; n++) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== CENTRAL) fail("目录损坏");
    const flags = buffer.readUInt16LE(offset + 8);
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const size = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const madeBy = buffer.readUInt16LE(offset + 4) >> 8;
    const externalAttributes = buffer.readUInt32LE(offset + 38);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const rawName = buffer.subarray(offset + 46, offset + 46 + nameLength).toString(flags & 0x800 ? "utf8" : "latin1");
    offset += 46 + nameLength + extraLength + commentLength;

    if (flags & 0x1) fail("不支持加密的压缩包");
    // Unix file type lives in the high 16 bits of the external attributes.
    if (madeBy === 3 && ((externalAttributes >>> 16) & 0o170000) === 0o120000) fail(`不能包含符号链接（${rawName}）`);
    if (rawName.endsWith("/")) continue; // directory entry
    const path = safeRelativePath(rawName);
    if (!path) continue;
    if (path.split("/").some((part) => part === "__MACOSX") || path.endsWith(".DS_Store")) continue;

    total += size;
    if (total > limits.maxBytes) fail(`解压后太大（最多 ${Math.round(limits.maxBytes / 1024 / 1024)} MiB）`);

    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== LOCAL) fail("文件头损坏");
    const start = localOffset + 30 + buffer.readUInt16LE(localOffset + 26) + buffer.readUInt16LE(localOffset + 28);
    const compressed = buffer.subarray(start, start + compressedSize);
    if (compressed.length !== compressedSize) fail("文件被截断");
    let data: Buffer;
    if (method === 0) data = Buffer.from(compressed);
    else if (method === 8) data = inflateRawSync(compressed, { maxOutputLength: Math.max(size, 1) });
    else fail(`不支持的压缩方式 ${method}`);
    if (data.length !== size) fail(`文件大小不符（${path}）`);
    entries.push({ path, data });
  }
  return entries;
}

/**
 * Write a ZIP archive: entries in the given order, deflated unless that
 * doesn't make them smaller. Names are stored as UTF-8. No ZIP64, so the
 * archive must stay under 4 GiB and 65535 entries (documents do).
 */
export function writeZip(entries: ZipEntry[], date = new Date()): Buffer {
  if (entries.length > 0xfffe) throw new Error("Too many entries for a ZIP archive.");
  const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const dosDate = ((Math.max(1980, date.getFullYear()) - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.path, "utf8");
    const deflated = deflateRawSync(entry.data);
    const stored = deflated.length >= entry.data.length;
    const body = stored ? entry.data : deflated;
    const checksum = crc32(entry.data);
    const flags = /[^ -~]/.test(entry.path) ? 0x800 : 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(stored ? 0 : 8, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(CENTRAL, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(stored ? 0 : 8, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, body);
    centrals.push(central, name);
    offset += local.length + name.length + body.length;
    if (offset > 0xffffffff) throw new Error("The ZIP archive would be too large.");
  }
  const centralSize = centrals.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(EOCD, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}
