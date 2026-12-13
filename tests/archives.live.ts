import test from "node:test";
import assert from "node:assert/strict";
import { crc32 } from "node:zlib";
import { unzipSync } from "fflate";
import { prepareArchive } from "../packages/core/archives";
import { generateBook, inspectBook } from "../packages/core/books";
import { catalog } from "../packages/core/catalog";
import { digest } from "../packages/core/state";
import { Storage, fileHash } from "../packages/core/storage";
import { manifest } from "../packages/core/grants";

// Small RAR 4 store-only fixture, all pages generated here. No external sample required.
function rar(files: Record<string, Uint8Array>) {
  function header(type: number, flags: number, length: number) {
    const b = Buffer.alloc(length);
    b[2] = type;
    b.writeUInt16LE(flags, 3);
    b.writeUInt16LE(length, 5);
    return b;
  }
  function checksum(b: Buffer) {
    b.writeUInt16LE(crc32(b.subarray(2)) & 65535, 0);
    return b;
  }
  const parts = [Buffer.from("526172211a0700", "hex"), checksum(header(0x73, 0, 13))];
  for (const [path, bytes] of Object.entries(files)) {
    const name = Buffer.from(path);
    const h = header(0x74, 0x8000, 32 + name.length);
    h.writeUInt32LE(bytes.length, 7);
    h.writeUInt32LE(bytes.length, 11);
    h[15] = 2;
    h.writeUInt32LE(crc32(bytes), 16);
    h[24] = 20;
    h[25] = 0x30;
    h.writeUInt16LE(name.length, 26);
    h[28] = 32;
    name.copy(h, 32);
    parts.push(checksum(h), Buffer.from(bytes));
  }
  parts.push(checksum(header(0x7b, 0, 7)));
  return Buffer.concat(parts);
}
test("7-Zip converts generated RAR pages to CBZ, preserves originals and refuses executables", async () => {
  const storage = new Storage(),
    title = catalog[0];
  const files = unzipSync(await generateBook(title, 1));
  for (const unsafe of [false, true]) {
    const bytes = rar(unsafe ? { ...files, "unexpected.exe": Buffer.from("inert") } : files);
    const sha256 = digest(bytes),
      file = sha256 + ".cbr";
    const path = await storage.publish(["Downloads", "Complete"], file, bytes);
    const [grant] = manifest([
      {
        title: title.id,
        kind: title.kind,
        year: title.year,
        season: 1,
        unit: 1,
        authorized: true,
        name: title.name,
        bytes: bytes.length,
        sha256,
        via: { type: "local", file },
        archive: { format: "cbr" },
      },
    ]);
    const result = prepareArchive(path, grant, title);
    if (unsafe) await assert.rejects(result, /UNSAFE_ARCHIVE/);
    else assert.equal((await inspectBook(await result)).pages, 3);
    assert.equal(await fileHash(path), sha256);
  }
});
