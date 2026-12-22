// Turns a "fragmented" MP4 (what Safari's and Chrome's video recorders write: one header, then many
// small moof+mdat pieces) into a normal MP4 like a camera file: one moov with full sample tables, then
// one mdat. Nothing is re-encoded: the same video and audio bytes are copied in the same order.

const fourcc = (dv, p) => String.fromCharCode(dv.getUint8(p), dv.getUint8(p + 1), dv.getUint8(p + 2), dv.getUint8(p + 3));

function boxes(dv, start, end) {
  const out = [];
  for (let p = start; p + 8 <= end;) {
    let size = dv.getUint32(p), hl = 8;
    const type = fourcc(dv, p + 4);
    if (size === 1) { size = Number(dv.getBigUint64(p + 8)); hl = 16; } else if (size === 0) size = end - p;
    if (size < hl || p + size > end) break;
    out.push({ type, p, size, c: p + hl, end: p + size });
    p += size;
  }
  return out;
}
const find = (dv, b, type) => boxes(dv, b.c, b.end).find((x) => x.type === type);

function box(type, ...parts) {
  const len = 8 + parts.reduce((n, x) => n + x.length, 0);
  const u8 = new Uint8Array(len), dv = new DataView(u8.buffer);
  dv.setUint32(0, len);
  for (let i = 0; i < 4; i++) u8[4 + i] = type.charCodeAt(i);
  let o = 8;
  for (const x of parts) { u8.set(x, o); o += x.length; }
  return u8;
}
function u32s(...vals) {
  const u8 = new Uint8Array(vals.length * 4), dv = new DataView(u8.buffer);
  vals.forEach((v, i) => dv.setUint32(i * 4, v >>> 0));
  return u8;
}
const copy = (u8, b) => u8.slice(b.p, b.end);

async function topLevel(blob) {
  const out = [];
  for (let p = 0; p + 8 <= blob.size;) {
    const dv = new DataView(await blob.slice(p, p + 16).arrayBuffer());
    let size = dv.getUint32(0);
    const type = fourcc(dv, 4);
    if (size === 1) size = Number(dv.getBigUint64(8)); else if (size === 0) size = blob.size - p;
    if (size < 8) break;
    out.push({ type, p, size });
    p += size;
  }
  return out;
}

export async function defragment(blob) {
  const top = await topLevel(blob);
  const ftypB = top.find((b) => b.type === "ftyp"), moovB = top.find((b) => b.type === "moov");
  if (!moovB || !top.some((b) => b.type === "moof")) return blob; // already a normal MP4 (or not an MP4)
  if (top.some((b) => !["ftyp", "moov", "moof", "mdat", "free", "skip", "styp", "sidx", "mfra", "uuid"].includes(b.type))) return blob;

  const moov = new Uint8Array(await blob.slice(moovB.p, moovB.p + moovB.size).arrayBuffer());
  const mdv = new DataView(moov.buffer);
  const root = { c: 8, end: moov.length };
  const mvhd = find(mdv, root, "mvhd");
  const mvex = find(mdv, root, "mvex");
  if (!mvhd) return blob;
  const movieScale = mdv.getUint32(mvhd.c + (mdv.getUint8(mvhd.c) === 1 ? 20 : 12));

  // Tracks, with their trex defaults.
  const tracks = new Map();
  for (const trak of boxes(mdv, 8, moov.length).filter((b) => b.type === "trak")) {
    const tkhd = find(mdv, trak, "tkhd"), mdia = find(mdv, trak, "mdia");
    const mdhd = mdia && find(mdv, mdia, "mdhd"), hdlr = mdia && find(mdv, mdia, "hdlr"), minf = mdia && find(mdv, mdia, "minf");
    const stbl = minf && find(mdv, minf, "stbl"), stsd = stbl && find(mdv, stbl, "stsd");
    if (!tkhd || !mdhd || !hdlr || !minf || !stsd) return blob;
    const id = mdv.getUint32(tkhd.c + (mdv.getUint8(tkhd.c) === 1 ? 20 : 12));
    tracks.set(id, { id, trak, tkhd, mdia, mdhd, hdlr, minf, stsd, timescale: mdv.getUint32(mdhd.c + (mdv.getUint8(mdhd.c) === 1 ? 20 : 12)),
      def: { dur: 0, size: 0, flags: 0 }, samples: [], chunks: [] });
  }
  if (mvex) for (const trex of boxes(mdv, mvex.c, mvex.end).filter((b) => b.type === "trex")) {
    const t = tracks.get(mdv.getUint32(trex.c + 4));
    if (t) t.def = { dur: mdv.getUint32(trex.c + 12), size: mdv.getUint32(trex.c + 16), flags: mdv.getUint32(trex.c + 20) };
  }

  // Read every fragment's sample list (sizes, durations, sync flags, composition offsets, file offsets).
  for (const mb of top.filter((b) => b.type === "moof")) {
    const u8 = new Uint8Array(await blob.slice(mb.p, mb.p + mb.size).arrayBuffer()), dv = new DataView(u8.buffer);
    let prevEnd = mb.p;
    for (const traf of boxes(dv, 8, u8.length).filter((b) => b.type === "traf")) {
      const tfhd = find(dv, traf, "tfhd");
      if (!tfhd) return blob;
      const tf = dv.getUint32(tfhd.c) & 0xffffff, t = tracks.get(dv.getUint32(tfhd.c + 4));
      if (!t) return blob;
      let q = tfhd.c + 8, base = null, dDur = t.def.dur, dSize = t.def.size, dFlags = t.def.flags;
      if (tf & 0x1) { base = Number(dv.getBigUint64(q)); q += 8; }
      if (tf & 0x2) q += 4;
      if (tf & 0x8) { dDur = dv.getUint32(q); q += 4; }
      if (tf & 0x10) { dSize = dv.getUint32(q); q += 4; }
      if (tf & 0x20) { dFlags = dv.getUint32(q); q += 4; }
      if (base === null) base = (tf & 0x20000) ? mb.p : prevEnd;
      const tfdt = find(dv, traf, "tfdt");
      if (tfdt) {
        const at = dv.getUint8(tfdt.c) === 1 ? Number(dv.getBigUint64(tfdt.c + 4)) : dv.getUint32(tfdt.c + 4);
        if (!t.samples.length) { t.start = at; t.time = at; }
        else {
          // Keep the timeline the recorder wrote: a gap or overlap between pieces goes into the last frame's length.
          const last = t.samples[t.samples.length - 1], gap = at - t.time;
          if (gap && last.dur + gap > 0) { last.dur += gap; t.time = at; }
        }
      }
      let next = null; // end of the previous run, for runs without a data offset
      for (const trun of boxes(dv, traf.c, traf.end).filter((b) => b.type === "trun")) {
        const v = dv.getUint8(trun.c), fl = dv.getUint32(trun.c) & 0xffffff, n = dv.getUint32(trun.c + 4);
        let r = trun.c + 8, off = next ?? base, firstFlags = null;
        if (fl & 0x1) { off = base + dv.getInt32(r); r += 4; }
        if (fl & 0x4) { firstFlags = dv.getUint32(r); r += 4; }
        const chunk = { off, n: 0, bytes: 0 };
        for (let i = 0; i < n; i++) {
          const dur = fl & 0x100 ? dv.getUint32((r += 4) - 4) : dDur;
          const size = fl & 0x200 ? dv.getUint32((r += 4) - 4) : dSize;
          let flags = fl & 0x400 ? dv.getUint32((r += 4) - 4) : dFlags;
          if (i === 0 && firstFlags !== null) flags = firstFlags;
          const cto = fl & 0x800 ? (v ? dv.getInt32((r += 4) - 4) : dv.getUint32((r += 4) - 4)) : 0;
          t.samples.push({ dur, size, sync: !(flags & 0x10000), cto });
          t.time = (t.time || 0) + dur;
          chunk.n++; chunk.bytes += size;
        }
        if (chunk.n) t.chunks.push(chunk);
        next = off + chunk.bytes;
        prevEnd = next;
      }
    }
  }
  const all = [...tracks.values()];
  if (all.some((t) => !t.samples.length)) return blob;

  // Even out the picture's timing. Phone recorders write uneven frame times (some frames 1/600 s
  // apart), which reads as a 600 fps video; a camera file has one steady frame rate. Every frame keeps
  // its place in order and the total length stays the same, so the sound stays in sync.
  for (const t of all) {
    if (fourcc(mdv, t.hdlr.c + 8) !== "vide" || t.samples.some((x) => x.cto)) continue;
    const total = (t.start || 0) + t.samples.reduce((n, x) => n + x.dur, 0);
    const scale = 90000, d = Math.round(((total / t.timescale) * scale) / t.samples.length);
    if (!(d > 0)) continue;
    for (const x of t.samples) x.dur = d;
    t.timescale = scale; t.newScale = true; t.start = 0;
  }

  // New layout: every run becomes one chunk, copied in the original file order.
  const order = all.flatMap((t) => t.chunks.map((c) => ({ t, c }))).sort((a, b) => a.c.off - b.c.off);
  let pos = 0;
  for (const { c } of order) { c.newOff = pos; pos += c.bytes; }
  const mdatSize = 8 + pos;
  if (mdatSize > 0xffffffff) return blob;

  const buildMoov = (dataStart) => {
    let longest = 0;
    const traks = all.map((t) => {
      const dur = t.samples.reduce((n, s) => n + s.dur, 0);
      const movieDur = Math.round((dur / t.timescale) * movieScale);
      longest = Math.max(longest, movieDur + Math.round(((t.start || 0) / t.timescale) * movieScale));
      // stts / ctts run-length tables
      const stts = [], ctts = [];
      for (const s of t.samples) {
        const a = stts[stts.length - 1];
        if (a && a[1] === s.dur) a[0]++; else stts.push([1, s.dur]);
        const b = ctts[ctts.length - 1];
        if (b && b[1] === s.cto) b[0]++; else ctts.push([1, s.cto]);
      }
      const stsc = [];
      t.chunks.forEach((c, i) => { const last = stsc[stsc.length - 1]; if (!last || last[1] !== c.n) stsc.push([i + 1, c.n, 1]); });
      const syncs = t.samples.map((s, i) => (s.sync ? i + 1 : 0)).filter(Boolean);
      const parts = [
        copy(moov, t.stsd),
        box("stts", u32s(0, stts.length, ...stts.flat())),
        ...(ctts.some((x) => x[1] !== 0) ? [box("ctts", u32s(t.samples.some((s) => s.cto < 0) ? 0x01000000 : 0, ctts.length, ...ctts.flat()))] : []),
        ...(syncs.length < t.samples.length ? [box("stss", u32s(0, syncs.length, ...syncs))] : []),
        box("stsc", u32s(0, stsc.length, ...stsc.flat())),
        box("stsz", u32s(0, 0, t.samples.length, ...t.samples.map((s) => s.size))),
        box("stco", u32s(0, t.chunks.length, ...t.chunks.map((c) => dataStart + c.newOff))),
      ];
      const minfKids = boxes(mdv, t.minf.c, t.minf.end).filter((b) => b.type !== "stbl").map((b) => copy(moov, b));
      const lead = Math.round(((t.start || 0) / t.timescale) * movieScale);
      const tkhd = copy(moov, t.tkhd), tdv = new DataView(tkhd.buffer);
      if (tdv.getUint8(8) === 1) tdv.setBigUint64(8 + 28, BigInt(movieDur + lead)); else tdv.setUint32(8 + 20, movieDur + lead);
      const mdhd = copy(moov, t.mdhd), hdv = new DataView(mdhd.buffer);
      if (hdv.getUint8(8) === 1) hdv.setBigUint64(8 + 24, BigInt(dur)); else hdv.setUint32(8 + 16, Math.min(dur, 0xffffffff));
      if (t.newScale) hdv.setUint32(8 + (hdv.getUint8(8) === 1 ? 20 : 12), t.timescale);
      // A track that starts a little late (e.g. video 40 ms after the sound) keeps that delay with an edit list.
      const delay = lead;
      const edts = delay > 0 ? [box("edts", box("elst", u32s(0, 2, delay, 0xffffffff, 0x00010000, movieDur, 0, 0x00010000)))] : [];
      return box("trak", tkhd, ...edts, box("mdia", mdhd, copy(moov, t.hdlr), box("minf", ...minfKids, box("stbl", ...parts))));
    });
    const mv = copy(moov, mvhd), vdv = new DataView(mv.buffer);
    if (vdv.getUint8(8) === 1) vdv.setBigUint64(8 + 24, BigInt(longest)); else vdv.setUint32(8 + 16, longest);
    const others = boxes(mdv, 8, moov.length).filter((b) => !["mvhd", "trak", "mvex"].includes(b.type)).map((b) => copy(moov, b));
    return box("moov", mv, ...traks, ...others);
  };

  // Always a plain camera-style file type. The recorder's own one ("iso5 … hlsf") says "streaming
  // pieces", which can make iPhone apps (e.g. YouTube's Shorts editor) read only part of the video.
  const ftyp = box("ftyp", new TextEncoder().encode("isom"), u32s(512), new TextEncoder().encode("isomiso2avc1mp41"));
  const size = buildMoov(0).length;
  const newMoov = buildMoov(ftyp.length + size + 8);
  if (newMoov.length !== size) return blob;
  const mdatHead = u32s(mdatSize, 0x6d646174); // "mdat"
  return new Blob([ftyp, newMoov, mdatHead, ...order.map(({ c }) => blob.slice(c.off, c.off + c.bytes))], { type: blob.type || "video/mp4" });
}
