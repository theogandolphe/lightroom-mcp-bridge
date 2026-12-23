import { inflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { zip } from '../scripts/zip.js';

/** Reads back an archive made by zip(): names and contents, from the central directory. */
function unzip(archive: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  const end = archive.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = archive.readUInt16LE(end + 10);
  let at = archive.readUInt32LE(end + 16);
  for (let i = 0; i < count; i += 1) {
    expect(archive.readUInt32LE(at)).toBe(0x02014b50);
    const method = archive.readUInt16LE(at + 10);
    const packed = archive.readUInt32LE(at + 20);
    const size = archive.readUInt32LE(at + 24);
    const nameLength = archive.readUInt16LE(at + 28);
    const local = archive.readUInt32LE(at + 42);
    const name = archive.subarray(at + 46, at + 46 + nameLength).toString('utf8');
    const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
    const body = archive.subarray(start, start + packed);
    const data = method === 8 ? inflateRawSync(body) : Buffer.from(body);
    expect(data.length).toBe(size);
    out.set(name, data);
    at += 46 + nameLength;
  }
  return out;
}

describe('zip writer', () => {
  it('round-trips files, with forward slashes and stored tiny files', () => {
    const text = Buffer.from('Soft S, black point lifted. '.repeat(200), 'utf8');
    const tiny = Buffer.from('x');
    const files = unzip(zip([
      { name: 'skill/SKILL.md', data: text },
      { name: 'skill/references/é.md', data: tiny }
    ]));
    expect([...files.keys()]).toEqual(['skill/SKILL.md', 'skill/references/é.md']);
    expect(files.get('skill/SKILL.md')?.equals(text)).toBe(true);
    expect(files.get('skill/references/é.md')?.equals(tiny)).toBe(true);
  });

  it('gives the same bytes for the same input', () => {
    const entries = [{ name: 'a.txt', data: Buffer.from('hello hello hello hello') }];
    expect(zip(entries).equals(zip(entries))).toBe(true);
  });
});
