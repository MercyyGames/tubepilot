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

// Names what a metadata block contained, for the "Removed" report.
const LABELS = [
  [/location|\xA9xyz|ISO6709/i, "GPS location"],
  [/\.make\b|\xA9mak/i, "Phone / camera make"],
  [/\.model\b|\xA9mod/i, "Phone / camera model"],
  [/software|\xA9swr|\xA9too|encoder/i, "Software / app version"],
  [/creationdate|\xA9day/i, "Recording date & time"],
  [/xmp|adobe/i, "XMP / editing data"],
  [/\xA9nam|title|comment|\xA9cmt|description/i, "Title / comments"],
];
function inspect(u8, p, size, found) {
  if (!found) return;
  let txt = "";
  const end = Math.min(p + size, p + 65536);
  for (let i = p; i < end; i++) txt += String.fromCharCode(u8[i]);
  for (const [re, label] of LABELS) if (re.test(txt)) found.add(label);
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

function child(dv, start, end, type) {
  for (let p = start, h; (h = readHeader(dv, p, end)); p += h.size) if (h.type === type) return { s: p + h.hl, e: p + h.size };
  return null;
}

// Byte ranges (absolute file offsets) of a track's samples, from its stco/co64 + stsc + stsz tables.
function sampleRanges(dv, s, e) {
  try {
    const mdia = child(dv, s, e, "mdia"), minf = mdia && child(dv, mdia.s, mdia.e, "minf"), stbl = minf && child(dv, minf.s, minf.e, "stbl");
    if (!stbl) return null;
    const stco = child(dv, stbl.s, stbl.e, "stco"), co64 = child(dv, stbl.s, stbl.e, "co64");
    const stsc = child(dv, stbl.s, stbl.e, "stsc"), stsz = child(dv, stbl.s, stbl.e, "stsz");
    if (!(stco || co64) || !stsc || !stsz) return null;
    const offsets = [];
    if (stco) { const n = dv.getUint32(stco.s + 4); for (let i = 0; i < n; i++) offsets.push(dv.getUint32(stco.s + 8 + i * 4)); }
    else { const n = dv.getUint32(co64.s + 4); for (let i = 0; i < n; i++) offsets.push(Number(dv.getBigUint64(co64.s + 8 + i * 8))); }
    const runs = [];
    const nr = dv.getUint32(stsc.s + 4);
    for (let i = 0; i < nr; i++) runs.push([dv.getUint32(stsc.s + 8 + i * 12), dv.getUint32(stsc.s + 12 + i * 12)]);
    const uniform = dv.getUint32(stsz.s + 4), count = dv.getUint32(stsz.s + 8);
    const sizeOf = (k) => uniform || dv.getUint32(stsz.s + 12 + k * 4);
    const ranges = [];
    let sample = 0, r = 0;
    for (let ch = 0; ch < offsets.length; ch++) {
      while (r + 1 < runs.length && runs[r + 1][0] <= ch + 1) r++;
      const per = runs[r]?.[1] || 0;
      let len = 0;
      for (let k = 0; k < per && sample < count; k++, sample++) len += sizeOf(sample);
      if (len) ranges.push([offsets[ch], len]);
    }
    return ranges;
  } catch { return null; } // malformed tables: the track is still removed from the index
}

function scrub(u8, dv, start, end, ranges, found) {
  let n = 0;
  for (let p = start, h; (h = readHeader(dv, p, end)); p += h.size) {
    if (META_BOXES.has(h.type)) { inspect(u8, p, h.size, found); toFree(u8, dv, p, h.size, h.hl); n++; }
    else if (h.type === "trak" && handlerOf(dv, p + h.hl, p + h.size) === "meta") {
      // Timed metadata (GPS from GoPro/Android "camm"/"gpmd", iPhone "mebx"): wipe its data too.
      const r = sampleRanges(dv, p + h.hl, p + h.size);
      if (r) ranges.push(...r);
      found?.add("Hidden sensor / GPS track");
      toFree(u8, dv, p, h.size, h.hl); n++;
    }
    else if (TIME_BOXES.has(h.type)) { zeroTimes(dv, p + h.hl); found?.add("File creation dates"); n++; }
    else if (CONTAINERS.has(h.type)) n += scrub(u8, dv, p + h.hl, p + h.size, ranges, found);
  }
  return n;
}

// Pushes file[a, b) into parts, with the given byte ranges replaced by zeros.
function pushWithZeros(parts, file, a, b, ranges) {
  let cur = a;
  for (const [o, len] of ranges) {
    const s = Math.max(o, cur), e = Math.min(o + len, b);
    if (e <= s) continue;
    if (s > cur) parts.push(file.slice(cur, s));
    parts.push(new Uint8Array(e - s));
    cur = e;
  }
  if (cur < b) parts.push(file.slice(cur, b));
}

export async function stripMetadata(file) {
  const isMp4 = /mp4|quicktime|m4v|3gp/i.test(file.type) || /\.(mp4|mov|m4v|3gp)$/i.test(file.name || "");
  if (!isMp4) return { file, stripped: false, changed: 0 };

  // Pass 1: list the top-level boxes (moov may be at the start or the end).
  const boxes = [];
  for (let off = 0; off < file.size;) {
    const head = await file.slice(off, off + 16).arrayBuffer();
    if (head.byteLength < 8) { boxes.push({ off, size: file.size - off, type: "rest" }); break; }
    const dvh = new DataView(head);
    let size = dvh.getUint32(0), hl = 8;
    const type = fourcc(dvh, 4);
    if (size === 1 && head.byteLength >= 16) { size = Number(dvh.getBigUint64(8)); hl = 16; }
    else if (size === 0) size = file.size - off;
    if (size < hl || off + size > file.size) {
      if (boxes.some((b) => b.type === "moov")) { boxes.push({ off, size: file.size - off, type: "rest" }); break; }
      throw new Error("This video file looks damaged; can't clean its metadata.");
    }
    boxes.push({ off, size, type, hl });
    off += size;
  }
  const moov = boxes.find((b) => b.type === "moov");
  if (!moov) throw new Error("Not a playable MP4/MOV file.");
  if (moov.size > 300 * 1048576) throw new Error("Video index too large to clean on this phone.");

  // Pass 2: clean the index (moov) and collect metadata-track data to wipe.
  const mu8 = new Uint8Array(await file.slice(moov.off, moov.off + moov.size).arrayBuffer());
  const raw = [];
  const found = new Set();
  let changed = scrub(mu8, new DataView(mu8.buffer), moov.hl, moov.size, raw, found);
  raw.sort((x, y) => x[0] - y[0]);
  const ranges = [];
  for (const [o, len] of raw) {
    const last = ranges[ranges.length - 1];
    if (last && o <= last[0] + last[1]) last[1] = Math.max(last[1], o + len - last[0]);
    else ranges.push([o, len]);
  }

  // Pass 3: assemble the clean file (same size, same offsets).
  const parts = [];
  for (const b of boxes) {
    if (b === moov) parts.push(mu8);
    else if (META_BOXES.has(b.type)) {
      if (b.size > 256 * 1048576) throw new Error("This video has an unusually large metadata block; can't clean it on this phone.");
      const u8 = new Uint8Array(await file.slice(b.off, b.off + b.size).arrayBuffer());
      inspect(u8, 0, b.size, found);
      toFree(u8, new DataView(u8.buffer), 0, b.size, b.hl);
      parts.push(u8); changed++;
    } else pushWithZeros(parts, file, b.off, b.off + b.size, ranges);
  }
  const ext = /quicktime|\.mov$/i.test(file.type + (file.name || "")) ? "mov" : "mp4";
  // Generic file name: the original name (often a date/time) is not kept.
  return { file: new File(parts, `video.${ext}`, { type: file.type || "video/mp4" }), stripped: true, changed, wiped: ranges.reduce((a, r) => a + r[1], 0),
    removed: [...found, "Original file name"] };
}

// Phones record "fragmented" MP4s whose header says the video is 0 seconds long. YouTube uses
// that length (with the shape) to decide whether an upload is a Short, so write the real length
// into the header (mvhd, tkhd, mdhd, mehd), in place. Lengths that are already right are kept.
export async function setDuration(blob, seconds) {
  if (!(seconds > 0)) return blob;
  const head = new DataView(await blob.slice(0, Math.min(blob.size, 64)).arrayBuffer());
  if (head.byteLength < 8) return blob;
  let p = 0, moov = null;
  for (let i = 0; i < 16 && p + 8 <= blob.size; i++) {
    const hb = new DataView(await blob.slice(p, p + 16).arrayBuffer());
    let size = hb.getUint32(0); const type = fourcc(hb, 4);
    if (size === 1) size = Number(hb.getBigUint64(8)); else if (size === 0) size = blob.size - p;
    if (size < 8) return blob;
    if (type === "moov") { moov = { p, size }; break; }
    p += size;
  }
  if (!moov || moov.size > 8 * 1048576) return blob;
  const u8 = new Uint8Array(await blob.slice(moov.p, moov.p + moov.size).arrayBuffer());
  const dv = new DataView(u8.buffer);
  let movieScale = 0, changed = false;
  // Replaces a length that is missing or clearly too short (recorders often write only the first fragment's).
  const put = (q, v1, val) => {
    const cur = v1 ? Number(dv.getBigUint64(q)) : dv.getUint32(q);
    if (cur >= val * 0.9) return;
    if (v1) dv.setBigUint64(q, BigInt(val)); else dv.setUint32(q, Math.min(val, 0xffffffff));
    changed = true;
  };
  const walk = (start, end) => {
    for (let q = start, h; (h = readHeader(dv, q, end)); q += h.size) {
      const c = q + h.hl, v1 = dv.getUint8(c) === 1;
      if (h.type === "mvhd") { movieScale = dv.getUint32(c + (v1 ? 20 : 12)); put(c + (v1 ? 24 : 16), v1, Math.round(seconds * movieScale)); }
      else if (h.type === "tkhd" && movieScale) put(c + (v1 ? 28 : 20), v1, Math.round(seconds * movieScale));
      else if (h.type === "mdhd") put(c + (v1 ? 24 : 16), v1, Math.round(seconds * dv.getUint32(c + (v1 ? 20 : 12))));
      else if (h.type === "mehd" && movieScale) put(c + 4, v1, Math.round(seconds * movieScale));
      else if (["moov", "trak", "mdia", "mvex"].includes(h.type)) walk(c, q + h.size);
    }
  };
  walk(8, u8.length);
  if (!changed) return blob;
  return new Blob([blob.slice(0, moov.p), u8, blob.slice(moov.p + moov.size)], { type: blob.type });
}
