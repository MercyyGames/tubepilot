// Removes metadata from MP4 / MOV (iPhone) videos without re-encoding.
// Metadata boxes are turned into same-size "free" (padding) boxes filled with zeros, so
// every byte offset in the file stays valid and video/audio data is untouched.
// Cleans: GPS location, device make/model, software, creation dates, Apple keys/ilst,
// XMP / uuid blocks, user data (udta) and timed-metadata tracks (iPhone "mebx").

const fourcc = (dv, p) => String.fromCharCode(dv.getUint8(p), dv.getUint8(p + 1), dv.getUint8(p + 2), dv.getUint8(p + 3));
const CONTAINERS = new Set(["moov", "trak", "mdia", "minf", "stbl", "edts", "dinf"]);
const META_BOXES = new Set(["udta", "meta", "uuid", "XMP_"]);
const TIME_BOXES = new Set(["mvhd", "tkhd", "mdhd"]);

function readHeader(dv, p, end) {
  if (p + 8 > end) return null;
  let size = dv.getUint32(p), hl = 8;
  const type = fourcc(dv, p + 4);
  if (size === 1) { if (p + 16 > end) return null; size = Number(dv.getBigUint64(p + 8)); hl = 16; }
  else if (size === 0) size = end - p;
  if (size < hl || p + size > end) return null;
  return { size, type, hl };
}

function toFree(u8, dv, p, size, hl) {
  u8[p + 4] = 0x66; u8[p + 5] = 0x72; u8[p + 6] = 0x65; u8[p + 7] = 0x65; // "free"
  u8.fill(0, p + hl, p + size);
}

function zeroTimes(dv, q) {
  if (dv.getUint8(q) === 1) { dv.setBigUint64(q + 4, 0n); dv.setBigUint64(q + 12, 0n); }
  else { dv.setUint32(q + 4, 0); dv.setUint32(q + 8, 0); }
}

function handlerOf(dv, start, end) {
  // trak -> mdia -> hdlr handler_type
  for (let p = start, h; (h = readHeader(dv, p, end)); p += h.size) {
    if (h.type === "mdia") {
      for (let q = p + h.hl, g; (g = readHeader(dv, q, p + h.size)); q += g.size)
        if (g.type === "hdlr") return fourcc(dv, q + g.hl + 8);
    }
  }
  return null;
}

function scrub(u8, dv, start, end) {
  let n = 0;
  for (let p = start, h; (h = readHeader(dv, p, end)); p += h.size) {
    if (META_BOXES.has(h.type)) { toFree(u8, dv, p, h.size, h.hl); n++; }
    else if (h.type === "trak" && handlerOf(dv, p + h.hl, p + h.size) === "meta") { toFree(u8, dv, p, h.size, h.hl); n++; }
    else if (TIME_BOXES.has(h.type)) { zeroTimes(dv, p + h.hl); n++; }
    else if (CONTAINERS.has(h.type)) n += scrub(u8, dv, p + h.hl, p + h.size);
  }
  return n;
}

export async function stripMetadata(file) {
  const isMp4 = /mp4|quicktime|m4v|3gp/i.test(file.type) || /\.(mp4|mov|m4v|3gp)$/i.test(file.name || "");
  if (!isMp4) return { file, stripped: false, changed: 0 };
  const parts = [];
  let changed = 0, off = 0, sawMoov = false;
  while (off < file.size) {
    const head = await file.slice(off, off + 16).arrayBuffer();
    if (head.byteLength < 8) { parts.push(file.slice(off)); break; } // trailing bytes: keep
    const dvh = new DataView(head);
    let size = dvh.getUint32(0), hl = 8;
    const type = fourcc(dvh, 4);
    if (size === 1 && head.byteLength >= 16) { size = Number(dvh.getBigUint64(8)); hl = 16; }
    else if (size === 0) size = file.size - off;
    if (size < hl || off + size > file.size) {
      if (sawMoov) { parts.push(file.slice(off)); break; }
      throw new Error("This video file looks damaged; can't clean its metadata.");
    }
    if (type === "moov") {
      if (size > 300 * 1048576) throw new Error("Video index too large to clean on this phone.");
      const u8 = new Uint8Array(await file.slice(off, off + size).arrayBuffer());
      changed += scrub(u8, new DataView(u8.buffer), hl, size);
      parts.push(u8); sawMoov = true;
    } else if (META_BOXES.has(type) && size < 64 * 1048576) {
      const u8 = new Uint8Array(await file.slice(off, off + size).arrayBuffer());
      toFree(u8, new DataView(u8.buffer), 0, size, hl);
      parts.push(u8); changed++;
    } else {
      parts.push(file.slice(off, off + size));
    }
    off += size;
  }
  if (!sawMoov) throw new Error("Not a playable MP4/MOV file.");
  const ext = /quicktime|\.mov$/i.test(file.type + (file.name || "")) ? "mov" : "mp4";
  // Generic file name: the original name (often a date/time) is not kept.
  return { file: new File(parts, `video.${ext}`, { type: file.type || "video/mp4" }), stripped: true, changed };
}
