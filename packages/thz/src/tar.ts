/**
 * The one-file tar archives Box's files API takes and returns. A file goes in as a single
 * entry named after it, and comes out as an archive whose one root entry is named after it.
 */

const BLOCK = 512;
const encoder = new TextEncoder();

function field(header: Uint8Array, offset: number, length: number, text: string): void {
  header.set(encoder.encode(text).subarray(0, length), offset);
}

function octal(header: Uint8Array, offset: number, length: number, value: number): void {
  field(header, offset, length, `${value.toString(8).padStart(length - 1, '0')}\0`);
}

function header(name: string, size: number, type: string): Uint8Array {
  const block = new Uint8Array(BLOCK);
  field(block, 0, 100, name);
  octal(block, 100, 8, 0o644);
  octal(block, 108, 8, 0);
  octal(block, 116, 8, 0);
  octal(block, 124, 12, size);
  octal(block, 136, 12, Math.floor(Date.now() / 1000));
  block[156] = type.charCodeAt(0);
  field(block, 257, 6, 'ustar\0');
  field(block, 263, 2, '00');
  block.fill(0x20, 148, 156);
  const sum = block.reduce((total, byte) => total + byte, 0);
  field(block, 148, 8, `${sum.toString(8).padStart(6, '0')}\0 `);
  return block;
}

function padded(data: Uint8Array): Uint8Array[] {
  const rest = data.length % BLOCK;
  return rest === 0 ? [data] : [data, new Uint8Array(BLOCK - rest)];
}

/** An archive holding one regular file. A name past ustar's 100 bytes goes in a GNU long-name entry. */
export function packFile(name: string, content: Uint8Array): Uint8Array<ArrayBuffer> {
  const nameBytes = encoder.encode(name);
  const parts: Uint8Array[] = [];
  if (nameBytes.length > 100) {
    const long = new Uint8Array(nameBytes.length + 1);
    long.set(nameBytes);
    parts.push(header('././@LongLink', long.length, 'L'), ...padded(long));
  }
  parts.push(header(name, content.length, '0'), ...padded(content), new Uint8Array(BLOCK * 2));
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function readOctal(block: Uint8Array, offset: number, length: number): number {
  const text = new TextDecoder().decode(block.subarray(offset, offset + length)).replace(/[\0 ]+$/, '').trim();
  return text === '' ? 0 : parseInt(text, 8);
}

/** The content of the archive's first regular file, skipping long-name and PAX entries before it. */
export function unpackFile(archive: Uint8Array): Uint8Array {
  for (let at = 0; at + BLOCK <= archive.length; ) {
    const block = archive.subarray(at, at + BLOCK);
    if (block.every((byte) => byte === 0)) break;
    const size = readOctal(block, 124, 12);
    const type = String.fromCharCode(block[156] || 0x30);
    const start = at + BLOCK;
    if (type === '0' || type === '7') return archive.slice(start, start + size);
    if (type === '5') throw new Error('Is a directory');
    if (!['L', 'K', 'x', 'g'].includes(type)) throw new Error(`Not a regular file (tar entry type ${type})`);
    at = start + Math.ceil(size / BLOCK) * BLOCK;
  }
  throw new Error('The archive holds no file');
}
