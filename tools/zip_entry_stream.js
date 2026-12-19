"use strict";
// Stream one entry out of a ZIP without loading the archive.
//
// Apple Health's export.zip is routinely 200 MB – 2 GB, and its export.xml can
// pass 4 GB uncompressed, so jszip (whole archive in memory) is not an option
// and ZIP64 has to be understood. Only "stored" (0) and "deflate" (8) are
// needed: that is all the iOS exporter writes.
const fs = require("node:fs");
const zlib = require("node:zlib");

const EOCD = 0x06054b50;
const EOCD64_LOCATOR = 0x07064b50;
const EOCD64 = 0x06064b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

function readAt(fd, position, length) {
  const buffer = Buffer.alloc(length);
  const read = fs.readSync(fd, buffer, 0, length, position);
  return buffer.subarray(0, read);
}

function u64(buffer, offset) {
  return Number(buffer.readBigUInt64LE(offset));
}

function findEndOfCentralDirectory(fd, size) {
  const tail = Math.min(size, 22 + 65535 + 20);
  const buffer = readAt(fd, size - tail, tail);
  for (let i = buffer.length - 22; i >= 0; i -= 1) {
    if (buffer.readUInt32LE(i) !== EOCD) continue;
    const record = {
      entries: buffer.readUInt16LE(i + 10),
      cdSize: buffer.readUInt32LE(i + 12),
      cdOffset: buffer.readUInt32LE(i + 16),
    };
    const locatorAt = i - 20;
    if (locatorAt >= 0 && buffer.readUInt32LE(locatorAt) === EOCD64_LOCATOR) {
      const eocd64Offset = u64(buffer, locatorAt + 8);
      const eocd64 = readAt(fd, eocd64Offset, 56);
      if (eocd64.readUInt32LE(0) === EOCD64) {
        record.entries = u64(eocd64, 32);
        record.cdSize = u64(eocd64, 40);
        record.cdOffset = u64(eocd64, 48);
      }
    }
    return record;
  }
  throw new Error("not_a_zip");
}

/** Every entry of the archive: { name, method, compressedSize, size, localOffset }. */
function listZipEntries(file) {
  const fd = fs.openSync(file, "r");
  try {
    const { size } = fs.fstatSync(fd);
    const end = findEndOfCentralDirectory(fd, size);
    const cd = readAt(fd, end.cdOffset, end.cdSize);
    const entries = [];
    let at = 0;
    while (at + 46 <= cd.length && cd.readUInt32LE(at) === CENTRAL) {
      const method = cd.readUInt16LE(at + 10);
      let compressedSize = cd.readUInt32LE(at + 20);
      let uncompressed = cd.readUInt32LE(at + 24);
      const nameLength = cd.readUInt16LE(at + 28);
      const extraLength = cd.readUInt16LE(at + 30);
      const commentLength = cd.readUInt16LE(at + 32);
      let localOffset = cd.readUInt32LE(at + 42);
      const name = cd.toString("utf8", at + 46, at + 46 + nameLength);
      // ZIP64 extended information: only the fields that overflowed are present,
      // in this fixed order.
      let extra = at + 46 + nameLength;
      const extraEnd = extra + extraLength;
      while (extra + 4 <= extraEnd) {
        const id = cd.readUInt16LE(extra);
        const length = cd.readUInt16LE(extra + 2);
        if (id === 0x0001) {
          let field = extra + 4;
          if (uncompressed === 0xffffffff) { uncompressed = u64(cd, field); field += 8; }
          if (compressedSize === 0xffffffff) { compressedSize = u64(cd, field); field += 8; }
          if (localOffset === 0xffffffff) { localOffset = u64(cd, field); field += 8; }
        }
        extra += 4 + length;
      }
      entries.push({ name, method, compressedSize, size: uncompressed, localOffset });
      at += 46 + nameLength + extraLength + commentLength;
    }
    return entries;
  } finally {
    fs.closeSync(fd);
  }
}

/** A readable stream of one entry's uncompressed bytes. */
function openZipEntryStream(file, entry) {
  const fd = fs.openSync(file, "r");
  let header;
  try { header = readAt(fd, entry.localOffset, 30); } finally { fs.closeSync(fd); }
  if (header.length < 30 || header.readUInt32LE(0) !== LOCAL) throw new Error("zip_local_header_missing");
  const dataStart = entry.localOffset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
  if (!entry.compressedSize) {
    const { Readable } = require("node:stream");
    return Readable.from([]);
  }
  const raw = fs.createReadStream(file, { start: dataStart, end: dataStart + entry.compressedSize - 1, highWaterMark: 1 << 20 });
  if (entry.method === 0) return raw;
  if (entry.method !== 8) throw new Error(`zip_method_${entry.method}_unsupported`);
  const inflate = zlib.createInflateRaw({ chunkSize: 1 << 20 });
  raw.on("error", (error) => inflate.destroy(error));
  return raw.pipe(inflate);
}

module.exports = { listZipEntries, openZipEntryStream };
