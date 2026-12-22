import Anthropic from "./vendor/anthropic.js";
import { stripMetadata, setDuration } from "./strip.js";
import { defragment } from "./remux.js";

// Recorder output is a "fragmented" MP4 that YouTube can file under Videos. Rebuild it as a normal
// MP4 (same frames and sound, no re-encode); if anything looks odd, keep the original.
async function normalMp4(blob) {
  try { return await defragment(blob); } catch (e) { console.warn("remux skipped", e); return blob; }
}

/* ---------------- basics ---------------- */
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fmtTime = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
const num = (n) => Number(n || 0).toLocaleString();

function status(el, msg, kind = "") {
  el = typeof el === "string" ? $(el) : el;
  el.textContent = msg;
  el.className = "status " + kind;
}

const SETTINGS_KEYS = ["clientId", "apiKey", "model", "niche", "audience", "goal", "footer"];
const settings = JSON.parse(localStorage.getItem("tp.settings") || "{}");
settings.model ||= "claude-opus-5-5";

function loadSettingsForm() {
  const map = { clientId: "setClientId", apiKey: "setApiKey", model: "setModel", niche: "setNiche", audience: "setAudience", goal: "setGoal", footer: "setFooter" };
  for (const k of SETTINGS_KEYS) if (settings[k] != null) $(map[k]).value = settings[k];
  $("saveSettings").onclick = () => {
    for (const k of SETTINGS_KEYS) settings[k] = $(map[k]).value.trim();
    localStorage.setItem("tp.settings", JSON.stringify(settings));
    status("setStatus", settings.clientId ? "Saved ✓ Now tap “Sign in with Google” at the top." : "Saved ✓", "ok");
    if (settings.clientId) $("welcome").hidden = true;
  };
}

function channelContext() {
  const parts = [];
  if (settings.niche) parts.push(`Niche: ${settings.niche}`);
  if (settings.audience) parts.push(`Audience: ${settings.audience}`);
  if (settings.goal) parts.push(`Goal: ${settings.goal}`);
  return parts.join("\n");
}

/* ---------------- tabs ---------------- */
document.querySelectorAll("nav.tabs button").forEach((b) => {
  b.onclick = () => showTab(b.dataset.tab);
});
function showTab(name) {
  document.querySelectorAll("nav.tabs button").forEach((x) => x.classList.toggle("active", x.dataset.tab === name));
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.id === "tab-" + name));
  window.scrollTo(0, 0);
}

/* ---------------- markdown (small, safe) ---------------- */
function md(text) {
  const lines = esc(text).split("\n");
  let html = "", list = null;
  const inline = (s) => s.replace(/\*\*(.+?)\*\*/g, "<b>$1</b>").replace(/\*(.+?)\*/g, "<i>$1</i>");
  const close = () => { if (list) { html += `</${list}>`; list = null; } };
  for (const raw of lines) {
    const l = raw.trimEnd();
    let m;
    if ((m = l.match(/^#{1,2}\s+(.*)/))) { close(); html += `<h2>${inline(m[1])}</h2>`; }
    else if ((m = l.match(/^#{3,6}\s+(.*)/))) { close(); html += `<h3>${inline(m[1])}</h3>`; }
    else if ((m = l.match(/^\s*[-*•]\s+(.*)/))) { if (list !== "ul") { close(); html += "<ul>"; list = "ul"; } html += `<li>${inline(m[1])}</li>`; }
    else if ((m = l.match(/^\s*\d+[.)]\s+(.*)/))) { if (list !== "ol") { close(); html += "<ol>"; list = "ol"; } html += `<li>${inline(m[1])}</li>`; }
    else if (!l.trim()) { close(); }
    else { close(); html += `<p>${inline(l)}</p>`; }
  }
  close();
  return `<div class="md">${html}</div>`;
}

/* ---------------- Claude ---------------- */
function aiReady() { return !!settings.apiKey; }

async function ai({ system, content, schema, maxTokens = 16000, effort = "medium" }) {
  if (!aiReady()) throw new Error("Add your Claude API key in Settings to use AI features.");
  const client = new Anthropic({ apiKey: settings.apiKey, dangerouslyAllowBrowser: true });
  const model = settings.model || "claude-opus-5-5";
  const output_config = { effort };
  if (schema) output_config.format = { type: "json_schema", schema };
  const req = {
    model,
    max_tokens: maxTokens,
    system,
    output_config,
    messages: [{ role: "user", content }],
  };
  // Server-side refusal fallback (not offered on Haiku).
  if (!model.includes("haiku")) {
    req.betas = ["server-side-fallback-2026-07-01"];
    req.fallbacks = "default";
  }
  let res;
  try {
    try {
      res = await client.beta.messages.create(req);
    } catch (e) {
      if (!(e instanceof Anthropic.BadRequestError) || !req.fallbacks) throw e;
      delete req.fallbacks; delete req.betas; // older accounts/models: plain request
      res = await client.beta.messages.create(req);
    }
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) throw new Error("Claude rejected the API key. Check it in Settings.");
    if (e instanceof Anthropic.RateLimitError) throw new Error("Claude rate limit hit. Wait a minute and try again.");
    if (e instanceof Anthropic.APIConnectionError) throw new Error("Couldn't reach Claude. Check your connection.");
    if (e instanceof Anthropic.APIError) throw new Error(`Claude error ${e.status ?? ""}: ${e.message}`);
    throw e;
  }
  if (res.stop_reason === "refusal") throw new Error("The AI declined this request.");
  const text = res.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  if (!schema) return text;
  try { return JSON.parse(text); }
  catch { throw new Error("The AI's answer was cut off. Try again."); }
}

const obj = (properties) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
const arr = (items) => ({ type: "array", items });
const str = { type: "string" };
const int = { type: "integer" };

/* ---------------- Google / YouTube ---------------- */
// Redirect sign-in (no popup), so it also works when the app runs from the iPhone Home Screen.
const SCOPES = [
  "https://www.googleapis.com/auth/youtube.upload",
  "https://www.googleapis.com/auth/youtube", // read + edit titles (Clean up titles); includes read-only access
  "https://www.googleapis.com/auth/yt-analytics.readonly",
].join(" ");
let auth = JSON.parse(localStorage.getItem("tp.auth") || "null");
const redirectUri = () => location.origin + location.pathname.replace(/index\.html$/, "");

function signIn(switchAccount = false) {
  if (!settings.clientId) { showTab("settings"); return alert("Add your Google OAuth Client ID in Settings first (see README)."); }
  const state = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
  localStorage.setItem("tp.oauthState", state);
  localStorage.setItem("tp.returnTab", document.querySelector(".tab.active")?.id.replace("tab-", "") || "auto");
  const q = new URLSearchParams({
    client_id: settings.clientId, redirect_uri: redirectUri(), response_type: "token",
    scope: SCOPES, include_granted_scopes: "true", state,
    prompt: switchAccount ? "select_account consent" : "select_account",
  });
  location.href = "https://accounts.google.com/o/oauth2/v2/auth?" + q;
}

function handleOAuthRedirect() {
  if (!/[#&](access_token|error)=/.test(location.hash)) return false;
  const h = new URLSearchParams(location.hash.slice(1));
  history.replaceState(null, "", location.pathname + location.search);
  if (h.get("error")) { alert("Google sign-in failed: " + h.get("error")); return false; }
  if (h.get("state") !== localStorage.getItem("tp.oauthState")) { alert("Sign-in check failed. Please sign in again."); return false; }
  localStorage.removeItem("tp.oauthState");
  if (!(h.get("scope") || "").includes("youtube.upload")) alert("You didn't allow uploading. Sign in again and tick every box Google shows.");
  auth = { scope: h.get("scope") || "", token: h.get("access_token"), expiry: Date.now() + (+h.get("expires_in") || 3600) * 1000 };
  localStorage.setItem("tp.auth", JSON.stringify(auth));
  localStorage.removeItem("tp.channel"); // may be a different account now
  return true;
}

const minutesLeft = () => (auth ? Math.floor((auth.expiry - Date.now()) / 60000) : 0);
function signOut() { auth = null; localStorage.removeItem("tp.auth"); renderAuth(); }

async function getToken(minMinutes = 1) {
  if (auth && minutesLeft() >= minMinutes) return auth.token;
  throw new Error("Please sign in with Google (top right). Sign-ins last 1 hour.");
}

async function gapi(url, opts = {}) {
  const token = await getToken();
  const res = await fetch(url, { ...opts, headers: { Authorization: `Bearer ${token}`, ...(opts.headers || {}) } });
  if (res.status === 401) { signOut(); throw new Error("Your Google sign-in expired. Sign in again (top right)."); }
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = (await res.json()).error?.message || msg; } catch {}
    throw new Error(`YouTube API ${res.status}: ${msg}`);
  }
  return res.status === 204 ? null : res.json();
}

function channelName() { return JSON.parse(localStorage.getItem("tp.channel") || "null")?.title; }

async function loadMyChannel() {
  if (!auth || minutesLeft() < 1) return renderAuth();
  try {
    const c = (await gapi("https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true")).items?.[0];
    if (!c) { alert("This Google account has no YouTube channel yet. Create one in the YouTube app, or switch account."); localStorage.removeItem("tp.channel"); }
    else localStorage.setItem("tp.channel", JSON.stringify({ id: c.id, title: c.snippet.title }));
  } catch (e) { console.warn(e); localStorage.removeItem("tp.channel"); }
  renderAuth();
}

function renderAuth() {
  const signedIn = auth && minutesLeft() >= 1;
  const name = signedIn ? channelName() : null;
  $("authBtn").textContent = name ? `📺 ${name}` : signedIn ? "Signed in (channel?)" : "Sign in with Google";
  const box = $("auChannel");
  box.innerHTML = name
    ? `Uploading to: <b>${esc(name)}</b> <span class="hint">(${minutesLeft()} min left on sign-in)</span><br><button class="small" id="auSwitch">Switch account / channel</button>`
    : signedIn
    ? `Signed in, but couldn't confirm your channel yet.<br><button class="small primary" id="auRetryCh">Check again</button> <button class="small" id="auSwitch">Switch account / channel</button>`
    : `<b>Not signed in.</b> Sign in <u>before</u> picking your video (the app reloads during sign-in).<br><button class="small primary" id="auSignIn">Sign in with Google</button>`;
  if ($("auSwitch")) $("auSwitch").onclick = () => signIn(true);
  if ($("auSignIn")) $("auSignIn").onclick = () => signIn();
  if ($("auRetryCh")) $("auRetryCh").onclick = () => loadMyChannel();
}

$("authBtn").onclick = () => {
  if (auth && minutesLeft() >= 1 && channelName()) {
    if (confirm(`Signed in as “${channelName()}”.\n\nSwitch to a different Google account or channel?`)) signIn(true);
  } else signIn();
};

function safeMeta(meta) {
  meta = structuredClone(meta);
  const sn = meta.snippet;
  const clean = (x) => String(x ?? "").replace(/[<>]/g, "");
  // Names on the Settings list never reach YouTube: not in the title, description or tags.
  if (stripOn()) { sn.title = removeNames(sn.title); sn.description = removeNames(sn.description); sn.tags = (sn.tags || []).filter((t) => removeNames(t) === String(t).trim()); }
  sn.title = clean(sn.title).replace(/\s+/g, " ").trim().slice(0, 100) || "New video";
  let d = clean(sn.description);
  const bytes = (x) => new TextEncoder().encode(x).length;
  while (bytes(d) > 4900) d = d.slice(0, -100);
  sn.description = d;
  const tags = [];
  let total = 0;
  for (let t of sn.tags || []) {
    t = clean(t).replace(/[,"]/g, " ").replace(/\s+/g, " ").trim();
    if (!t || t.length > 100 || tags.includes(t)) continue;
    const cost = t.length + (t.includes(" ") ? 2 : 0) + (tags.length ? 1 : 0); // YouTube counts quotes + commas
    if (total + cost > 480) break;
    tags.push(t); total += cost;
  }
  sn.tags = tags;
  return meta;
}

async function uploadVideo(file, meta, onProgress) {
  meta = safeMeta(meta);
  const token = await getToken();
  const init = await fetch("https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json; charset=UTF-8",
      "X-Upload-Content-Type": file.type || "video/*",
      "X-Upload-Content-Length": String(file.size),
    },
    body: JSON.stringify(meta),
  });
  if (!init.ok) {
    let msg = init.statusText;
    try { msg = (await init.json()).error?.message || msg; } catch {}
    throw new Error(`Upload couldn't start (${init.status}): ${msg}`);
  }
  const location = init.headers.get("Location");
  if (!location) throw new Error("YouTube didn't return an upload address.");
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", location);
    xhr.setRequestHeader("Authorization", `Bearer ${token}`);
    xhr.setRequestHeader("Content-Type", file.type || "video/*");
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve(JSON.parse(xhr.responseText));
      else reject(new Error(`Upload failed (${xhr.status}): ${xhr.responseText.slice(0, 300)}`));
    };
    xhr.onerror = () => reject(new Error("Upload interrupted. Keep the app open and on Wi-Fi, then try again."));
    xhr.send(file);
  });
}

async function setThumbnail(videoId, blob) {
  return gapi(`https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=${encodeURIComponent(videoId)}`, {
    method: "POST", headers: { "Content-Type": "image/jpeg" }, body: blob,
  });
}

/* ---------------- frame helpers ---------------- */
// Waits for a media event, but never forever: fails on "error" or after a timeout.
function onceEvent(el, ev, ms = 20000) {
  return new Promise((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); el.removeEventListener(ev, ok); el.removeEventListener("error", bad); };
    const ok = (e) => { cleanup(); resolve(e); };
    const bad = () => { cleanup(); reject(new Error("This video can't be read on this phone. Try exporting it as MP4/MOV.")); };
    const timer = setTimeout(() => { cleanup(); reject(new Error("The video stopped responding. Close other apps and try again.")); }, ms);
    el.addEventListener(ev, ok, { once: true });
    el.addEventListener("error", bad, { once: true });
  });
}

// iOS only loads video frames for elements that are in the page and have been played once.
function stagedVideo(url, preload = "auto") {
  const v = document.createElement("video");
  v.muted = true; v.playsInline = true; v.preload = preload; v.src = url;
  $("stage").appendChild(v);
  v.dispose = () => { v.pause(); v.removeAttribute("src"); v.load(); v.remove(); };
  return v;
}
async function loaded(v, need = 2) {
  if (v.readyState >= need) return;
  const ev = need >= 2 ? "loadeddata" : "loadedmetadata";
  const p = onceEvent(v, ev);
  v.play().catch(() => {});
  await p;
  v.pause();
}
async function seekTo(v, t) {
  const p = onceEvent(v, "seeked", 15000);
  v.currentTime = Math.min(Math.max(0, t), Math.max(0, v.duration - 0.1));
  await p;
}

async function grabFrames(url, times, width = 384) {
  const v = stagedVideo(url);
  try {
    await loaded(v);
    const c = document.createElement("canvas");
    const h = Math.round(width * (v.videoHeight / v.videoWidth || 9 / 16));
    c.width = width; c.height = h;
    const ctx = c.getContext("2d");
    const out = [];
    for (const t of times) {
      await seekTo(v, t);
      ctx.drawImage(v, 0, 0, width, h);
      out.push(c.toDataURL("image/jpeg", 0.6));
    }
    return out;
  } finally { v.dispose(); }
}
const imgBlock = (dataUrl) => ({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: dataUrl.split(",")[1] } });

/* ---------------- UPLOAD TAB ---------------- */
const up = { file: null, url: null, thumbBlob: null };

function setUploadFile(file) {
  up.file = file;
  up.thumbBlob = null; up.thumbSource = null;
  $("thumbCanvas").hidden = true; $("thumbText").value = "";
  $("upTitle").value = ""; $("upDesc").value = ""; $("upTags").value = "";
  $("optOut").innerHTML = ""; $("upShort").checked = false; $("upStatus").textContent = "";
  renderTitleScore();
  if (up.url) URL.revokeObjectURL(up.url);
  up.url = URL.createObjectURL(file);
  const v = $("upPreview");
  v.src = up.url; v.hidden = false;
  $("upFileInfo").textContent = `${file.name} · ${(file.size / 1048576).toFixed(1)} MB`;
  v.onloadedmetadata = () => {
    $("upFileInfo").textContent += ` · ${fmtTime(v.duration)} · ${v.videoWidth}×${v.videoHeight}${lowResWarning(v.videoWidth, v.videoHeight)}`;
    if (v.videoHeight > v.videoWidth && v.duration <= 180) $("upShort").checked = true;
  };
}
$("upFile").onchange = (e) => e.target.files[0] && setUploadFile(e.target.files[0]);

/* ---------- MP3 + picture -> video (sound and pixels only: no tags, EXIF, GPS or dates carried over) ---------- */
const mv = { audio: null, image: null, busy: false };
function mvShowInfo() {
  const a = mv.audio ? `🎵 ${esc(mv.audio.name)}` : "🎵 no audio yet";
  const i = mv.image ? `🖼 ${esc(mv.image.name)}` : "🖼 no picture yet";
  $("mvInfo").innerHTML = `${a}<br>${i}`;
}
$("mvAudio").onchange = (e) => { if (e.target.files[0]) mv.audio = e.target.files[0]; e.target.value = ""; mvShowInfo(); };
$("mvImage").onchange = (e) => { if (e.target.files[0]) mv.image = e.target.files[0]; e.target.value = ""; mvShowInfo(); };

async function loadPicture(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } catch {
    throw new Error("That picture can't be opened here. Use a JPG or PNG (for HEIC, screenshot the photo and use the screenshot).");
  } finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
}

// Picture fitted inside the frame, with a blurred copy filling the empty space.
function composePicture(img, W, H) {
  const c = document.createElement("canvas");
  c.width = W; c.height = H;
  const ctx = c.getContext("2d");
  const iw = img.naturalWidth || 1, ih = img.naturalHeight || 1;
  ctx.fillStyle = "#000"; ctx.fillRect(0, 0, W, H);
  const bs = Math.max(W / iw, H / ih);
  if (HAS_FILTER) ctx.filter = "blur(30px) brightness(0.5)";
  ctx.drawImage(img, (W - iw * bs) / 2, (H - ih * bs) / 2, iw * bs, ih * bs);
  if (HAS_FILTER) ctx.filter = "none";
  else { ctx.fillStyle = "rgba(0,0,0,.6)"; ctx.fillRect(0, 0, W, H); }
  const s = Math.min(W / iw, H / ih);
  ctx.drawImage(img, (W - iw * s) / 2, (H - ih * s) / 2, iw * s, ih * s);
  return c;
}

const SHAPES = { wide: [1920, 1080], tall: [1080, 1920], square: [1080, 1080] }; // 1080p

// Records the picture with the audio playing over it. `r` must come from makeRenderer(audioUrl),
// created inside a tap. Takes as long as the audio. Returns the raw recording.
async function makeAudioVideo({ image, shape, r, onProgress = () => {} }) {
  const [W, H] = SHAPES[shape] || SHAPES.wide;
  const pic = composePicture(await loadPicture(image), W, H);
  const v = r.v;
  await loaded(v, 1);
  const dur = v.duration;
  if (!isFinite(dur) || dur <= 0) throw new Error("That audio file can't be read here. Try an MP3 or M4A.");
  await seekTo(v, 0);
  const canvas = document.createElement("canvas");
  canvas.width = W; canvas.height = H;
  $("stage").appendChild(canvas);
  const ctx = canvas.getContext("2d");
  const stream = canvas.captureStream(30);
  r.dest.stream.getAudioTracks().forEach((t) => stream.addTrack(t));
  const mime = pickMime();
  const rec = new MediaRecorder(stream, mime ? { mimeType: mime, videoBitsPerSecond: 5e6, audioBitsPerSecond: 192000 } : undefined);
  const chunks = [];
  rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  const stopped = new Promise((res) => (rec.onstop = res));
  try {
    await r.actx.resume?.();
    ctx.drawImage(pic, 0, 0);
    rec.start(1000);
    await v.play();
    await new Promise((resolve, reject) => {
      let lastT = v.currentTime, lastMove = performance.now(), retries = 0;
      const tick = () => {
        ctx.drawImage(pic, 0, 0);
        onProgress(v.currentTime, dur);
        if (v.ended || v.currentTime >= dur - 0.05) return resolve();
        const now = performance.now();
        if (v.currentTime !== lastT) { lastT = v.currentTime; lastMove = now; retries = 0; }
        else if (now - lastMove > 2500) {
          if (++retries > 4) return reject(new Error("Making the video got stuck (a call, or the app left the screen?). Keep the app open and try again."));
          r.actx.resume?.(); v.play().catch(() => {}); lastMove = now;
        }
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    ctx.drawImage(pic, 0, 0);
    await sleep(300); // let the last bit of sound reach the recorder
  } finally {
    v.pause();
    if (rec.state !== "inactive") rec.stop();
    stream.getVideoTracks().forEach((t) => t.stop());
    canvas.remove();
  }
  await stopped;
  const type = (mime || "video/mp4").split(";")[0];
  let blob = new Blob(chunks, { type });
  if (type.includes("mp4")) blob = await normalMp4(await setDuration(blob, dur));
  return { file: new File([blob], `video.${type.includes("webm") ? "webm" : "mp4"}`, { type, lastModified: Date.now() }), duration: dur };
}

// Every upload's description: "Subscribe" then the track name.
const songDescription = (track) => `Subscribe\n${cleanNew(String(track)).replace(/[<>]/g, "").trim()}`;
// New uploads: artist names removed from titles unless switched off in Settings (remembered on this phone).
const stripOn = () => localStorage.getItem("tp.strip") !== "off";
// Listed names go first, so "Song - Treblo" isn't read as "Artist - Song".
const cleanNew = (t) => (stripOn() ? removeNames(stripArtistsCore(removeNames(splitBrand(t)[0]))) : splitBrand(t)[0]);
// "Names to always remove" (Settings): artists, producers or anyone else, removed wherever they appear.
const blockedNames = () => (localStorage.getItem("tp.names") ?? "Treblo").split(/[,\n]/).map((n) => n.trim()).filter((n) => n.length >= 2);
function removeNames(text, names = blockedNames()) {
  if (!names.length || !text) return String(text ?? "");
  return cleanDescription(String(text), "", "", names);
}
$("setNames").value = blockedNames().join(", ");
const APP_VERSION = 26;
$("appVersion").textContent = `TubePilot version ${APP_VERSION}`;
$("setNames").onchange = () => localStorage.setItem("tp.names", $("setNames").value);
$("setStrip").checked = stripOn();
$("setStrip").onchange = () => localStorage.setItem("tp.strip", $("setStrip").checked ? "on" : "off");
// New upload titles end with " - Channel Name" unless switched off in Settings.
const brandOn = () => localStorage.getItem("tp.brand") !== "off";
$("setBrand").checked = brandOn();
$("setBrand").onchange = () => localStorage.setItem("tp.brand", $("setBrand").checked ? "on" : "off");
function brandTitle(t) {
  const core = cleanNew(t).trim(), brand = channelName();
  if (!core || !brandOn() || !brand) return core.slice(0, 100);
  return `${core.slice(0, 97 - brand.length)} - ${brand}`;
}
const audioTitle = (f) => f.name.replace(/\.[^.]+$/, "").replace(/_+/g, " ").replace(/\s+/g, " ").trim().slice(0, 100);

$("mvGo").onclick = async () => {
  if (mv.busy) return;
  if (!mv.audio || !mv.image) return alert("Choose an audio file (MP3) and a picture first.");
  if (!window.MediaRecorder) return alert("This browser can't record video. Update iOS to 15 or newer.");
  const autoUp = $("mvAuto").checked;
  if (autoUp) {
    const prob = signInProblem();
    if (prob) return alert(prob.replace("pick the video", "tap Make video"));
    if ($("upPrivacy").value === "schedule" && !$("upSchedule").value) return alert("Visibility is set to Schedule: pick the publish time in step 3 first.");
  }
  mv.busy = true;
  const btn = $("mvGo"), bar = $("mvProgress");
  btn.disabled = true; bar.hidden = false; bar.firstElementChild.style.width = "0";
  $("mvStatus").scrollIntoView({ behavior: "smooth", block: "center" });
  const aurl = URL.createObjectURL(mv.audio);
  const r = makeRenderer(aurl); // inside the tap, so iPhone lets the sound play into the recording
  const wake = await keepAwake();
  try {
    status("mvStatus", "Loading audio and picture…");
    const shape = $("mvShape").value;
    const made = await makeAudioVideo({
      image: mv.image, shape, r,
      onProgress: (t, d) => {
        bar.firstElementChild.style.width = `${Math.min(100, (t / d) * 100).toFixed(0)}%`;
        status("mvStatus", `Making video… ${fmtTime(t)} / ${fmtTime(d)}. It takes as long as the audio, so keep the app open and the screen on.${shape === "tall" && d > 180 ? "\nOver 3 minutes, so YouTube will treat it as a normal video, not a Short." : ""}`);
      },
    });
    const dur = made.duration;
    status("mvStatus", "Removing metadata…");
    const clean = await stripMetadata(made.file);
    setUploadFile(clean.file);
    $("upTitle").value = $("mvTitle").value.trim().slice(0, 100) || audioTitle(mv.audio); renderTitleScore();
    $("upDesc").value = songDescription($("upTitle").value);
    $("upCategory").value = "10";
    if (shape === "tall" && dur <= 180) $("upShort").checked = true;
    bar.firstElementChild.style.width = "100%";
    if (autoUp) {
      status("mvStatus", `Video ready ✓ ${fmtTime(dur)}. MP3 tags, photo EXIF, location and dates were not copied.\nUploading to ${channelName() || "your channel"}… keep the app open.`, "ok");
      $("upStatus").scrollIntoView({ behavior: "smooth", block: "center" });
      await doUpload();
      const res = $("upStatus").textContent;
      status("mvStatus", /Uploaded ✓/.test(res) ? `Done ✓ Made and uploaded.\n${res}` : `Video made, but the upload didn't finish:\n${res}\nTap ⬆️ Upload to YouTube below to try again.`, /Uploaded ✓/.test(res) ? "ok" : "err");
      return;
    }
    status("mvStatus", `Video ready ✓ ${fmtTime(dur)}, ${(clean.file.size / 1048576).toFixed(1)} MB.\nOnly the sound and picture were used: MP3 tags, photo EXIF, location and dates were not copied.\nIt's now loaded at the top of this page. Check the title below, then tap ⬆️ Upload to YouTube.`, "ok");
    $("upNotes").scrollIntoView({ behavior: "smooth", block: "center" });
  } catch (e) {
    status("mvStatus", e.message, "err");
  } finally {
    r.close();
    URL.revokeObjectURL(aurl);
    wake?.release?.().catch?.(() => {});
    mv.busy = false; btn.disabled = false;
  }
};

$("upPrivacy").onchange = () => { $("schedWrap").hidden = $("upPrivacy").value !== "schedule"; };

function scoreTitle(t) {
  const checks = [];
  const len = t.length;
  checks.push([len >= 30 && len <= 65, len < 30 ? "Too short: aim for 30–65 chars" : len > 65 ? "Gets cut off on phones: aim ≤ 65 chars" : "Good length"]);
  checks.push([/\d/.test(t), /\d/.test(t) ? "Has a number" : "A number often lifts clicks (e.g. “5 mics”, “$19”)"]);
  checks.push([/\b(I|my|we)\b/i.test(t) || /\byou\b/i.test(t), "Personal or “you” framing"]);
  checks.push([/(why|how|secret|never|stop|actually|surprising|mistake|vs\.?|tested|tried|best|worst|truth)/i.test(t), "Curiosity or stakes word"]);
  checks.push([!/^[A-Z0-9 !?]{12,}$/.test(t), "Not ALL CAPS"]);
  checks.push([(t.match(/[!?]/g) || []).length <= 2, "Not spammy punctuation"]);
  const score = Math.round((checks.filter((c) => c[0]).length / checks.length) * 100);
  return { score, checks };
}
function renderTitleScore() {
  const t = $("upTitle").value;
  $("titleCount").textContent = `${t.length}/100`;
  if (!t) { $("titleScore").innerHTML = ""; return; }
  const { score, checks } = scoreTitle(t);
  $("titleScore").innerHTML = `<b>Title score ${score}/100</b><br>` +
    checks.map(([ok, msg]) => `<span class="tag ${ok ? "good" : "bad"}">${ok ? "✓" : "•"} ${esc(msg)}</span>`).join("");
}
$("upTitle").oninput = renderTitleScore;

function freeOptimize(notes) {
  const words = (notes + " " + (settings.niche || "")).toLowerCase().match(/[a-z0-9$]{3,}/g) || [];
  const stop = new Set("the and for with that this was are you your have from but not they them what when then than into about just very really".split(" "));
  const tags = [...new Set(words.filter((w) => !stop.has(w)))].slice(0, 15);
  const topic = (notes.split(/[.!?\n]/)[0].trim().replace(/^(i|we)\s+(tried|tested|made|did|built|reviewed)\s+/i, "").slice(0, 50) || "this")
    .replace(/^./, (c) => c.toUpperCase());
  return {
    titles: [
      ...(notes.split(/[.!?\n]/)[0].trim().length >= 15 && notes.split(/[.!?\n]/)[0].trim().length <= 65
        ? [{ title: notes.split(/[.!?\n]/)[0].trim().replace(/^./, (c) => c.toUpperCase()), why: "Your own words" }] : []),
      { title: `I Tried ${topic} — Here's What Happened`, why: "Personal + curiosity" },
      { title: `${topic}: The Truth Nobody Tells You`, why: "Stakes + curiosity" },
      { title: `Stop Doing This Before You Try ${topic}`, why: "Warning hook" },
    ],
    description: `${notes}\n\n⏱ Chapters\n0:00 Intro\n\n${settings.footer || "Subscribe for more!"}`,
    tags,
  };
}

function normalizeOpt(r, notes) {
  const free = freeOptimize(notes || "My new video");
  r = { ...r };
  r.titles = (r.titles || []).filter((t) => t?.title?.trim());
  if (!r.titles.length) r.titles = free.titles;
  if (!Array.isArray(r.tags)) r.tags = free.tags;
  if (typeof r.description !== "string") r.description = free.description;
  return r;
}

function renderOptimizer(r) {
  r = normalizeOpt(r, stripOn() ? cleanNew($("upNotes").value) : $("upNotes").value);
  const out = $("optOut");
  let html = "<h3>Pick a title</h3>";
  html += r.titles.map((t, i) => `<button class="pick" data-i="${i}">${esc(t.title)}<small>${esc(t.why)} · score ${scoreTitle(t.title).score}</small></button>`).join("");
  if (r.thumbnailText?.length) html += `<h3>Thumbnail text ideas</h3><p>${r.thumbnailText.map(esc).join(" · ")}</p>`;
  if (r.hook) html += `<h3>First 5 seconds (say this)</h3><p>${esc(r.hook)}</p>`;
  if (r.bestTime) html += `<h3>When to post</h3><p>${esc(r.bestTime)}</p>`;
  if (r.pinnedComment) html += `<h3>Pinned comment</h3><p>${esc(r.pinnedComment)}</p>`;
  if (r.tips?.length) html += `<h3>Watch-time tips for this video</h3><ul>${r.tips.map((t) => `<li>${esc(t)}</li>`).join("")}</ul>`;
  out.innerHTML = html;
  out.querySelectorAll(".pick").forEach((b) => (b.onclick = () => { $("upTitle").value = r.titles[b.dataset.i].title; renderTitleScore(); }));
  $("upTitle").value = r.titles[0].title; renderTitleScore();
  $("upDesc").value = songDescription($("upNotes").value.trim().split("\n")[0].slice(0, 100) || r.titles[0].title);
  $("upTags").value = r.tags.join(", ");
  if (r.thumbnailText?.[0] && !$("thumbText").value) $("thumbText").value = r.thumbnailText[0];
}

async function aiOptimize({ notes, url, duration, isShort }) {
  const content = [];
  if (url && duration) (await grabFrames(url, [duration * 0.1, duration * 0.4, duration * 0.75])).forEach((f) => content.push(imgBlock(f)));
  content.push({ type: "text", text:
    `Video notes from the creator:\n${notes}\n\nChannel:\n${channelContext() || "(not given)"}\n` +
    `Format: ${isShort ? "YouTube Short (vertical, under 3 min)" : "long-form video"}\n` +
    (content.length ? "Frames from the video are attached.\n" : "") +
    `Description footer to end the description with:\n${settings.footer || "(none)"}` });
  return ai({
    system: "Never include any artist, producer, featured or other person's name in titles, descriptions, tags or thumbnail text: use only the song or video name. You are a YouTube growth strategist. Write packaging that earns clicks honestly (no misleading clickbait) and keeps viewers watching. Titles must stay under 70 characters. Tags: 8-15 relevant search phrases. The description's first two lines must hook and contain the main search keyword; include a chapters stub when long-form.",
    content,
    schema: obj({
      titles: arr(obj({ title: str, why: str })),
      description: str, tags: arr(str), thumbnailText: arr(str),
      hook: str, bestTime: str, pinnedComment: str, tips: arr(str),
    }),
  });
}

$("optimizeBtn").onclick = async () => {
  const notes = stripOn() ? cleanNew($("upNotes").value.trim()) : $("upNotes").value.trim();
  if (!notes) return alert("Tell me what the video is about first (step 2).");
  const btn = $("optimizeBtn");
  if (!aiReady()) { renderOptimizer(freeOptimize(notes)); return; }
  btn.disabled = true; btn.textContent = "Thinking…";
  try {
    renderOptimizer(await aiOptimize({ notes, url: up.url, duration: $("upPreview").duration || 0, isShort: $("upShort").checked }));
  } catch (e) { alert(e.message); }
  finally { btn.disabled = false; btn.textContent = "✨ Optimize with AI"; }
};

$("councilTitleBtn").onclick = () => {
  const titles = [...$("optOut").querySelectorAll(".pick")].map((b) => b.firstChild.textContent);
  const current = $("upTitle").value.trim();
  const list = [...new Set([current, ...titles].filter(Boolean))];
  if (!list.length) return alert("Get some title ideas first (Optimize), or type a title.");
  $("coQuestion").value = `Which of these titles will get the most clicks AND the right viewers for this video? Rank them and suggest a better one if you can.\n\nVideo: ${$("upNotes").value.trim()}\n\nTitles:\n${list.map((t, i) => `${i + 1}. ${t}`).join("\n")}`;
  showTab("council");
};

/* thumbnail */
async function drawThumb(source) {
  const c = $("thumbCanvas"), ctx = c.getContext("2d");
  const sw = source.videoWidth || source.naturalWidth || source.width, sh = source.videoHeight || source.naturalHeight || source.height;
  const s = Math.max(1280 / sw, 720 / sh);
  ctx.fillStyle = "#000"; ctx.fillRect(0, 0, 1280, 720);
  ctx.drawImage(source, (1280 - sw * s) / 2, (720 - sh * s) / 2, sw * s, sh * s);
  const text = $("thumbText").value.trim().toUpperCase();
  if (text) {
    ctx.font = "900 120px -apple-system, Impact, sans-serif";
    ctx.textAlign = "left"; ctx.lineJoin = "round";
    const lines = wrap(ctx, text, 760).slice(0, 3);
    lines.forEach((l, i) => {
      const y = 170 + i * 130;
      ctx.lineWidth = 18; ctx.strokeStyle = "#000"; ctx.strokeText(l, 50, y);
      ctx.fillStyle = i === lines.length - 1 ? "#ffde00" : "#fff"; ctx.fillText(l, 50, y);
    });
  }
  c.hidden = false;
  up.thumbBlob = await new Promise((r) => c.toBlob(r, "image/jpeg", 0.9));
  up.thumbSource = source;
}
function wrap(ctx, text, maxW) {
  const words = text.split(/\s+/), lines = [];
  let line = "";
  for (const w of words) {
    const test = line ? line + " " + w : w;
    if (ctx.measureText(test).width > maxW && line) { lines.push(line); line = w; } else line = test;
  }
  if (line) lines.push(line);
  return lines;
}
$("grabFrameBtn").onclick = () => {
  const v = $("upPreview");
  if (!up.file) return alert("Pick a video first.");
  const snap = document.createElement("canvas");
  snap.width = v.videoWidth; snap.height = v.videoHeight;
  snap.getContext("2d").drawImage(v, 0, 0);
  drawThumb(snap);
};
$("thumbFile").onchange = (e) => {
  const f = e.target.files[0]; if (!f) return;
  const img = new Image();
  img.onload = () => drawThumb(img);
  img.src = URL.createObjectURL(f);
};
$("thumbText").oninput = () => up.thumbSource && drawThumb(up.thumbSource);

async function doUpload() {
  if (!up.file) return alert("Pick a video first.");
  const isShort = $("upShort").checked;
  let title = isShort ? cleanNew($("upTitle").value.trim()).slice(0, 100) : brandTitle($("upTitle").value.trim());
  if (!title) return alert("Add a title.");
  let desc = $("upDesc").value.trim() || songDescription($("upNotes").value.trim().split("\n")[0].slice(0, 100) || title);
  if (isShort && !/#shorts/i.test(title + desc)) desc = (desc ? desc + "\n\n" : "") + "#Shorts";
  let privacy = $("upPrivacy").value, publishAt;
  if (privacy === "schedule") {
    const when = $("upSchedule").value;
    if (!when) return alert("Pick a date and time to publish.");
    if (new Date(when) - Date.now() < 20 * 60000) return alert("Pick a publish time at least 20 minutes from now.");
    publishAt = new Date(when).toISOString();
    privacy = "private";
  }
  const meta = {
    snippet: {
      title, description: desc, categoryId: $("upCategory").value,
      tags: $("upTags").value.split(",").map((t) => t.trim()).filter(Boolean).slice(0, 30),
    },
    status: { privacyStatus: privacy, selfDeclaredMadeForKids: $("upKids").checked, ...(publishAt ? { publishAt } : {}) },
  };
  const btn = $("uploadBtn"), bar = $("upProgress");
  btn.disabled = true; bar.hidden = false; bar.firstElementChild.style.width = "0";
  status("upStatus", "Uploading… keep the app open.");
  try {
    status("upStatus", "Removing metadata (location, device, dates)…");
    const clean = await stripMetadata(up.file);
    const video = await uploadVideo(clean.file, meta, (p) => {
      bar.firstElementChild.style.width = `${(p * 100).toFixed(0)}%`;
      status("upStatus", `Uploading… ${(p * 100).toFixed(0)}% (keep the app open)`);
    });
    let msg = `Uploaded ✓ to ${channelName() || "your channel"}  https://youtu.be/${video.id}${clean.stripped ? `\nMetadata removed ✓ (${clean.removed.join(", ")})` : "\n(Not MP4/MOV, so metadata was left as is)"}`;
    if (up.thumbBlob) {
      try { await setThumbnail(video.id, up.thumbBlob); msg += "\nThumbnail set ✓"; }
      catch (e) { msg += `\nThumbnail not set: ${e.message}`; }
    }
    if (video.status?.uploadStatus === "rejected") msg += "\nYouTube rejected the file.";
    status("upStatus", msg + "\nIf it says “private (locked)”, see README → API audit.", "ok");
  } catch (e) {
    status("upStatus", e.message, "err");
  } finally { btn.disabled = false; }
}
$("uploadBtn").onclick = doUpload;

/* ---------------- SHORTS TAB ---------------- */
const sh = { file: null, url: null, duration: 0, clips: [], audio: false, pics: [] };

function shMp3Info() {
  const n = sh.pics.length;
  $("shMp3Info").innerHTML = `${sh.audio ? `🎵 ${esc(sh.file.name)}` : "🎵 no audio yet"}<br>🖼 ${n ? `${n} photo${n > 1 ? "s" : ""}` : "no photos yet"}`;
}
$("shAudio").onchange = (e) => {
  const f = e.target.files[0]; e.target.value = ""; if (!f) return;
  sh.file = f; sh.audio = true; sh.duration = 0;
  if (sh.url) URL.revokeObjectURL(sh.url);
  sh.url = URL.createObjectURL(f);
  $("shFile").value = "";
  $("shClips").innerHTML = ""; $("shAllBtn").hidden = true;
  shMp3Info();
  status("shStatus", sh.pics.length ? "Song and photos ready. Tap Find best moments." : "Now choose your photo(s).");
};
$("shPics").onchange = async (e) => {
  const files = [...e.target.files]; e.target.value = "";
  if (!files.length) return;
  sh.pics = [];
  for (const f of files.slice(0, 20)) { try { sh.pics.push(await loadPicture(f)); } catch (err) { alert(err.message); } }
  shMp3Info();
  if (sh.audio && sh.pics.length) status("shStatus", "Song and photos ready. Tap Find best moments.");
};

$("shFile").onchange = (e) => {
  const f = e.target.files[0]; if (!f) return;
  sh.file = f; sh.audio = false; $("shAllBtn").hidden = true;
  if (sh.url) URL.revokeObjectURL(sh.url);
  sh.url = URL.createObjectURL(f);
  $("shSource").src = sh.url;
  $("shClips").innerHTML = "";
  status("shStatus", `${f.name} loaded.`);
};

async function loudnessCurve(file, duration, step = 0.5) {
  // Whole-file audio decoding is memory-hungry on phones: only for files <= 300 MB and <= 15 min.
  // Longer or bigger videos use the motion scan instead.
  if (file.size > 300 * 1048576 || !(duration > 0) || duration > 15 * 60) return null;
  try {
    const buf = await file.arrayBuffer();
    let audio;
    try {
      // Decode at a low sample rate to keep memory small.
      audio = await new OfflineAudioContext(1, 1, 22050).decodeAudioData(buf);
    } catch {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      try { audio = await ctx.decodeAudioData(buf); } finally { ctx.close(); }
    }
    const data = audio.getChannelData(0), sr = audio.sampleRate, hop = Math.floor(sr * step);
    const curve = [];
    for (let i = 0; i + hop <= data.length; i += hop) {
      let sum = 0;
      for (let j = i; j < i + hop; j += 8) sum += data[j] * data[j];
      curve.push(Math.sqrt(sum / (hop / 8)));
    }
    return curve;
  } catch { return null; }
}

// Scans frames for movement/scene changes: works for any video size without loading it into memory.
async function motionCurve(url, duration, onStatus) {
  const N = Math.min(240, Math.max(20, Math.floor(duration / 2)));
  const step = duration / N;
  const v = stagedVideo(url);
  try {
    await loaded(v);
    const c = document.createElement("canvas");
    c.width = 48; c.height = 27;
    const ctx = c.getContext("2d", { willReadFrequently: true });
    const curve = [];
    let prev = null;
    for (let i = 0; i < N; i++) {
      await seekTo(v, i * step + step / 2);
      ctx.drawImage(v, 0, 0, 48, 27);
      const d = ctx.getImageData(0, 0, 48, 27).data;
      const g = new Float32Array(48 * 27);
      for (let j = 0; j < g.length; j++) g[j] = d[j * 4] * 0.3 + d[j * 4 + 1] * 0.59 + d[j * 4 + 2] * 0.11;
      let diff = 0;
      if (prev) for (let j = 0; j < g.length; j++) diff += Math.abs(g[j] - prev[j]);
      curve.push(diff / g.length);
      prev = g;
      if (i % 10 === 0) onStatus(`Scanning the video for action… ${Math.round((i / N) * 100)}%`);
    }
    if (curve.length > 1) curve[0] = curve[1];
    return { curve, step };
  } finally { v.dispose(); }
}

function pickMoments(curve, duration, len, count, minGap = len, step = 0.5) {
  const n = Math.max(1, Math.floor(len / step));
  const cands = [];
  if (curve && curve.length > n) {
    const max = Math.max(...curve) || 1, norm = curve.map((x) => x / max);
    const mean = norm.reduce((a, b) => a + b, 0) / norm.length;
    const stride = Math.max(1, Math.round(1 / step)), head = Math.max(1, Math.floor(3 / step));
    for (let s = 0; s + n <= norm.length; s += stride) {
      const win = norm.slice(s, s + n);
      const avg = win.reduce((a, b) => a + b, 0) / n;
      const opening = win.slice(0, head).reduce((a, b) => a + b, 0) / Math.min(head, win.length);
      const peaks = win.filter((x) => x > mean * 1.8).length / n; // laughs, shouts, hype
      const silence = win.filter((x) => x < mean * 0.15).length / n; // dead air hurts retention
      cands.push({ start: s * step, score: avg + 0.6 * opening + 0.8 * peaks - 1.2 * silence });
    }
  } else {
    for (let t = 0; t + len <= duration; t += len / 2) cands.push({ start: t, score: 1 - Math.abs(t / duration - 0.35) });
  }
  cands.sort((a, b) => b.score - a.score);
  // Every clip comes from a different part of the video: starts are at least minGap apart
  // (never overlapping). If the video is too short for that spacing, relax to "no overlap".
  const chosen = [];
  for (const gap of [minGap, len]) {
    for (const c of cands) {
      if (chosen.length >= count) break;
      if (chosen.every((x) => Math.abs(x.start - c.start) >= gap)) chosen.push(c);
    }
  }
  return chosen.map((c) => ({ start: c.start, end: Math.min(duration, c.start + len), score: c.score, hook: "", title: "", why: "" }));
}

async function findMoments({ file, url, duration, len, count, notes, minGap = len, onStatus, audioOnly = false }) {
  onStatus("Listening for the best moments…");
  let curve = await loudnessCurve(file, duration), step = 0.5;
  if (!curve) {
    try { ({ curve, step } = await motionCurve(url, duration, onStatus)); }
    catch { curve = null; onStatus("Couldn't scan this video; spreading clips evenly instead."); }
  }
  const pool = pickMoments(curve, duration, len, aiReady() ? Math.min(count * 2, 12) : count, minGap, step);
  if (!audioOnly) {
    onStatus("Grabbing frames…");
    for (const c of pool) c.frames = await grabFrames(url, [c.start + len * 0.1, c.start + len * 0.5, c.start + len * 0.9], 320);
  } else pool.forEach((c) => (c.frames = []));
  let clips = pool.slice(0, count);
  if (aiReady()) {
    onStatus("AI is watching the moments and writing hooks…");
    try {
      const content = [];
      pool.forEach((c, i) => {
        content.push({ type: "text", text: `Moment ${i}: ${fmtTime(c.start)}–${fmtTime(c.end)} (audio energy rank ${i + 1})${audioOnly ? " (song only, no frames)" : ""}` });
        c.frames.forEach((f) => content.push(imgBlock(f)));
      });
      content.push({ type: "text", text: `Video context: ${notes || "(none)"}\nChannel:\n${channelContext() || "(none)"}\nPick the best ${count} moments to become YouTube Shorts. Each pick must be a different moment number.` });
      const r = await ai({
        system: "You are a short-form video editor. You see 3 frames (start, middle, end) from each candidate moment of a long video. Choose the moments most likely to stop the scroll and be watched to the end. For each, write an on-screen hook (max 8 words, no emojis) and a Shorts title (max 60 chars). Never include any artist, producer, featured or other person's name in hooks or titles. Return picks best-first.",
        content,
        schema: obj({ picks: arr(obj({ moment: int, hook: str, title: str, why: str })) }),
        effort: "low",
      });
      const picked = [];
      for (const p of r.picks) {
        const c = pool[p.moment];
        if (c && picked.length < count && !picked.some((x) => x.start === c.start)) picked.push({ ...c, hook: p.hook, title: p.title, why: p.why });
      }
      for (const c of pool) if (picked.length < count && !picked.some((x) => x.start === c.start)) picked.push(c);
      clips = picked;
    } catch (e) { onStatus(`AI step skipped: ${e.message}`, "err"); await sleep(1500); }
  }
  return clips;
}

let lastProbe = { w: 0, h: 0 };
async function probeDuration(url) {
  const v = stagedVideo(url, "metadata");
  try {
    await loaded(v, 1);
    if (!(v.duration > 0) || !isFinite(v.duration)) throw new Error("Can't read this video's length. Try exporting it as MP4/MOV.");
    lastProbe = { w: v.videoWidth, h: v.videoHeight };
    return v.duration;
  } finally { v.dispose(); }
}
// iPhone can hand the browser a smaller copy of a video picked from Photos. Say so, and how to avoid it.
function lowResWarning(w, h) {
  if (!w || !h || Math.min(w, h) >= 1080) return "";
  return `\n⚠️ This copy is only ${Math.min(w, h)}p, so it will upload as ${Math.min(w, h)}p. Your iPhone sent a smaller copy. For 1080p: in the photo picker tap “Options” and choose “Current” (or save the video to Files and pick it from Browse), then pick it again.`;
}

$("shFindBtn").onclick = async () => {
  if (!sh.file) return alert("Pick a long video, or an MP3 + photos, first.");
  if (sh.audio && !sh.pics.length) return alert("Choose at least one photo for your Shorts.");
  const btn = $("shFindBtn"); btn.disabled = true;
  try {
    sh.duration = await probeDuration(sh.url);
    const len = Math.min(+$("shLen").value, sh.duration), count = +$("shCount").value;
    sh.clips = await findMoments({ file: sh.file, url: sh.url, duration: sh.duration, len, count, notes: $("shNotes").value.trim(), audioOnly: sh.audio, minGap: Math.max(len, sh.duration / (count * 2)), onStatus: (m, k) => status("shStatus", m, k) });
    if (sh.audio) sh.clips.forEach((c, i) => (c.frames = [composePicture(sh.pics[i % sh.pics.length], 180, 320).toDataURL("image/jpeg", 0.7)]));
    renderClipCards($("shClips"), sh.clips, { url: sh.url, renderable: true });
    $("shAllBtn").hidden = !sh.clips.length;
    status("shStatus", `Found ${sh.clips.length} moments. Edit the hook text, then render one, or tap “Make all & upload”.`, "ok");
  } catch (e) { status("shStatus", e.message, "err"); }
  finally { btn.disabled = false; }
};

function renderClipCards(box, clips, { url, renderable }) {
  box.innerHTML = "";
  const pv = document.createElement("video");
  pv.playsInline = true; pv.controls = true; pv.hidden = true; pv.src = url;
  box.appendChild(pv);
  clips.forEach((c, i) => {
    const d = document.createElement("div");
    d.className = "clip";
    d.innerHTML = `
      <b>Short ${i + 1}</b> <span class="meta">${fmtTime(c.start)}–${fmtTime(c.end)}${c.why ? " · " + esc(c.why) : ""}</span><br>
      ${(c.frames || []).map((f) => `<img src="${f}" alt="">`).join("")}
      <input class="hook" placeholder="On-screen hook text" value="${esc(c.hook)}">
      <input class="title" placeholder="${renderable ? "Short title" : "Blank = full video title + (Part N)"}" value="${esc(c.title)}" maxlength="90">
      <div class="row">
        <button class="small prev">▶ Preview</button>
        ${renderable ? `<button class="small primary render">🎬 Render Short</button>` : ""}
      </div>
      <div class="result"></div>`;
    d.querySelector(".hook").oninput = (e) => (c.hook = e.target.value);
    d.querySelector(".title").oninput = (e) => (c.title = e.target.value);
    d.querySelector(".prev").onclick = () => previewClip(c, pv);
    if (renderable) d.querySelector(".render").onclick = (e) => renderShort(c, d.querySelector(".result"), e.target);
    box.appendChild(d);
  });
}

function previewClip(c, v) {
  v.hidden = false;
  v.currentTime = c.start; v.play();
  const stop = () => { if (v.currentTime >= c.end) { v.pause(); v.removeEventListener("timeupdate", stop); } };
  v.addEventListener("timeupdate", stop);
  v.scrollIntoView({ behavior: "smooth", block: "center" });
}

const HAS_FILTER = "filter" in CanvasRenderingContext2D.prototype;

function pickMime() {
  const opts = ["video/mp4;codecs=avc1.42E01E,mp4a.40.2", "video/mp4", "video/webm;codecs=vp9,opus", "video/webm"];
  return opts.find((m) => window.MediaRecorder?.isTypeSupported?.(m)) || "";
}

// Must be called inside a tap. One player is reused for every Short in a job (phones have few
// video decoders). Its sound is routed only into the recording, never to the speaker.
let silentUrl = null;
function silentClip() {
  if (silentUrl) return silentUrl;
  const n = 800, buf = new ArrayBuffer(44 + n * 2), d = new DataView(buf);
  const w = (o, str) => [...str].forEach((c, i) => d.setUint8(o + i, c.charCodeAt(0)));
  w(0, "RIFF"); d.setUint32(4, 36 + n * 2, true); w(8, "WAVEfmt "); d.setUint32(16, 16, true);
  d.setUint16(20, 1, true); d.setUint16(22, 1, true); d.setUint32(24, 8000, true); d.setUint32(28, 16000, true);
  d.setUint16(32, 2, true); d.setUint16(34, 16, true); w(36, "data"); d.setUint32(40, n * 2, true);
  return (silentUrl = URL.createObjectURL(new Blob([buf], { type: "audio/wav" })));
}

function makeRenderer(url = silentClip()) {
  const actx = new (window.AudioContext || window.webkitAudioContext)();
  actx.resume?.().catch?.(() => {});
  const v = document.createElement("video");
  v.playsInline = true; v.preload = "auto"; v.src = url;
  $("stage").appendChild(v);
  const src = actx.createMediaElementSource(v);
  const dest = actx.createMediaStreamDestination();
  src.connect(dest);
  v.play().then(() => v.pause()).catch(() => {});
  let closed = false;
  return {
    v, actx, dest,
    setSource(u) { v.pause(); v.src = u; v.load(); },
    close() {
      if (closed) return; closed = true;
      v.pause(); v.removeAttribute("src"); v.load(); v.remove();
      actx.close().catch(() => {});
    },
  };
}

async function renderClip(c, { r, layout, still = null, onProgress = () => {} }) {
  const v = r.v;
  await loaded(v, 1);
  v.pause();
  const W = 1080, H = 1920, S = W / 720; // 1080p; S scales the text and bar drawn for 720 wide
  // The blurred background is drawn small and stretched: looks the same and is far cheaper on a phone.
  const bg = document.createElement("canvas");
  bg.width = 135; bg.height = 240;
  const bgx = bg.getContext("2d");
  const canvas = document.createElement("canvas");
  canvas.width = W; canvas.height = H;
  $("stage").appendChild(canvas);
  const ctx = canvas.getContext("2d");
  const stream = canvas.captureStream(30);
  r.dest.stream.getAudioTracks().forEach((t) => stream.addTrack(t));
  const mime = pickMime();
  const rec = new MediaRecorder(stream, mime ? { mimeType: mime, videoBitsPerSecond: 10e6, audioBitsPerSecond: 192000 } : undefined);
  const chunks = [];
  rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  const done = new Promise((res) => (rec.onstop = res));

  await seekTo(v, c.start);
  const total = c.end - c.start;
  const draw = () => {
    const vw = v.videoWidth || 16, vh = v.videoHeight || 9;
    ctx.fillStyle = "#000"; ctx.fillRect(0, 0, W, H);
    if (still) ctx.drawImage(still, 0, 0, W, H);
    else if (layout === "crop") {
      const s = Math.max(W / vw, H / vh);
      ctx.drawImage(v, (W - vw * s) / 2, (H - vh * s) / 2, vw * s, vh * s);
    } else {
      const bw = bg.width, bh = bg.height, bs = Math.max(bw / vw, bh / vh);
      if (HAS_FILTER) bgx.filter = "blur(3px) brightness(0.55)";
      bgx.drawImage(v, (bw - vw * bs) / 2, (bh - vh * bs) / 2, vw * bs, vh * bs);
      if (!HAS_FILTER) { bgx.fillStyle = "rgba(0,0,0,.65)"; bgx.fillRect(0, 0, bw, bh); }
      ctx.imageSmoothingQuality = "low";
      ctx.drawImage(bg, 0, 0, W, H);
      ctx.imageSmoothingQuality = "high";
      const s = W / vw;
      ctx.drawImage(v, 0, (H - vh * s) / 2, W, vh * s);
    }
    const t = v.currentTime - c.start;
    if (c.hook && (layout === "blur" || t < 5)) {
      ctx.font = `800 ${54 * S}px -apple-system, Impact, sans-serif`;
      ctx.textAlign = "center"; ctx.lineJoin = "round";
      wrap(ctx, c.hook.toUpperCase(), W - 80 * S).slice(0, 3).forEach((l, i) => {
        const y = (200 + i * 66) * S;
        ctx.lineWidth = 10 * S; ctx.strokeStyle = "#000"; ctx.strokeText(l, W / 2, y);
        ctx.fillStyle = "#fff"; ctx.fillText(l, W / 2, y);
      });
    }
    ctx.fillStyle = "rgba(255,255,255,.25)"; ctx.fillRect(0, H - 10 * S, W, 10 * S);
    ctx.fillStyle = "#ff3b30"; ctx.fillRect(0, H - 10 * S, W * Math.min(1, Math.max(0, t / total)), 10 * S);
  };

  try {
    await r.actx.resume?.();
    draw();
    rec.start(1000);
    await v.play();
    await new Promise((resolve, reject) => {
      let lastT = v.currentTime, lastMove = performance.now(), retries = 0;
      const tick = () => {
        draw();
        onProgress(Math.min(100, Math.max(0, ((v.currentTime - c.start) / total) * 100)).toFixed(0));
        if (v.currentTime >= c.end || v.ended) return resolve();
        const now = performance.now();
        if (v.currentTime !== lastT) { lastT = v.currentTime; lastMove = now; retries = 0; }
        else if (now - lastMove > 2500) {
          // Paused by a call, Siri, the app going to the background, or a decoder hiccup: nudge it.
          if (++retries > 4) return reject(new Error("Rendering got stuck (a call, or the app left the screen?). Keep the app open and try again."));
          r.actx.resume?.(); v.play().catch(() => {}); lastMove = now;
        }
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
  } finally {
    v.pause();
    if (rec.state !== "inactive") rec.stop();
    stream.getVideoTracks().forEach((t) => t.stop());
    canvas.remove();
  }
  await done;
  const type = (mime || "video/mp4").split(";")[0];
  let blob = new Blob(chunks, { type });
  if (type.includes("mp4")) blob = await normalMp4(await setDuration(blob, total)); // real length in the header, so YouTube sees a Short
  return { blob, type, name: `short-${Math.round(c.start)}s.${type.includes("webm") ? "webm" : "mp4"}` };
}

// The photo used for Short i in MP3 mode (fitted to 9:16 with a blurred fill).
const shStill = (c) => (sh.audio ? composePicture(sh.pics[Math.max(0, sh.clips.indexOf(c)) % sh.pics.length], 1080, 1920) : null);

async function renderShort(c, resultEl, btn) {
  if (!window.MediaRecorder) return alert("This browser can't record video. Update iOS to 15 or newer.");
  btn.disabled = true;
  const r = makeRenderer(sh.url);
  try {
    const raw = await renderClip(c, { r, layout: $("shLayout").value, still: shStill(c), onProgress: (p) => (btn.textContent = `Rendering ${p}%`) });
    btn.textContent = "Removing metadata…";
    const clean = await stripMetadata(new File([raw.blob], raw.name, { type: raw.type }));
    const out = { blob: clean.file, name: raw.name, type: raw.type };
    const url = URL.createObjectURL(out.blob);
    resultEl.innerHTML = `<video src="${url}" controls playsinline></video>
      ${removedText(clean)}
      <div class="row"><a download="${out.name}" href="${url}"><button class="small">💾 Save</button></a>
      <button class="small primary send">⬆️ Upload this Short</button>
      <button class="small ytapp">📱 Post in YouTube app</button></div>
      <p class="status sendStatus"></p>`;
    // Uploads straight to YouTube as a Short, right here: no trip to the Upload tab.
    const send = resultEl.querySelector(".send"), msg = resultEl.querySelector(".sendStatus");
    // Hands the finished Short to the YouTube app (iPhone share sheet), which posts it through its own
    // Shorts screen. The title and description are copied first, ready to paste there.
    resultEl.querySelector(".ytapp").onclick = () => {
      const m = shortMeta(c, sh.clips.indexOf(c)).snippet;
      const file = new File([out.blob], out.name, { type: out.type || "video/mp4" });
      navigator.clipboard?.writeText(`${m.title}\n\n${m.description}`).catch(() => {});
      if (navigator.canShare?.({ files: [file] })) {
        navigator.share({ files: [file] })
          .then(() => status(msg, "Sent to the share sheet. In YouTube: paste the title (it's copied), then post.\nIf YouTube wasn't in the list: tap Save, then open YouTube → + → Short → pick the video.", "ok"))
          .catch((e) => e.name !== "AbortError" && status(msg, `Couldn't open the share sheet: ${e.message}`, "err"));
      } else {
        status(msg, "This phone can't share files from here. Tap 💾 Save, then open the YouTube app → + → Short → pick the video from your Photos. The title is copied, ready to paste.", "err");
      }
    };
    send.onclick = async () => {
      if (minutesLeft() < 5) return alert("Sign in with Google first (button at the top), then tap Upload this Short again.");
      send.disabled = true;
      try {
        const v = await uploadShort(out.blob, c, sh.clips.indexOf(c), (p) => status(msg, `Uploading… ${Math.round(p * 100)}% (keep the app open)`));
        status(msg, `Uploaded as a Short ✓ to ${channelName() || "your channel"}  https://youtu.be/${v.id}\nYouTube can take a few minutes to process it before it appears under Shorts.`, "ok");
        send.textContent = "✓ Uploaded";
        const head = `Uploaded ✓ to ${channelName() || "your channel"}  https://youtube.com/shorts/${v.id}`;
        checkShort(v.id, (t) => status(msg, `${head}\n${t}`, "ok"));
      } catch (e) { status(msg, e.message, "err"); send.disabled = false; }
    };
  } catch (e) {
    resultEl.innerHTML = `<p class="status err">${esc(e.message)}</p>`;
  } finally {
    btn.disabled = false; btn.textContent = "🎬 Render Short";
    r.close();
  }
}

// After an upload, asks YouTube what it received (size, length, processing) so we can see why it was
// or wasn't treated as a Short. Waits while YouTube is still processing (up to about 6 minutes).
async function checkShort(id, show) {
  for (let i = 0; i < 24; i++) {
    let v;
    try {
      v = (await gapi(`https://www.googleapis.com/youtube/v3/videos?part=fileDetails,processingDetails,contentDetails&id=${encodeURIComponent(id)}`)).items?.[0];
    } catch (e) { return show(`Couldn't check it on YouTube: ${e.message}`); }
    if (!v) return show("YouTube can't find this video yet.");
    const pd = v.processingDetails || {}, vs = v.fileDetails?.videoStreams?.[0];
    const secs = Math.round((v.fileDetails?.durationMs || 0) / 1000);
    if (pd.processingStatus === "processing" || !vs) {
      show(`YouTube is still processing it… (checking again in 15 s)`);
      await new Promise((r) => setTimeout(r, 15000));
      continue;
    }
    const w = vs.widthPixels, h = vs.heightPixels, rot = vs.rotation;
    const tall = h >= w || rot === "clockwise" || rot === "counterClockwise";
    const facts = `YouTube received: ${w}×${h}${vs.frameRateFps ? ` at ${Math.round(vs.frameRateFps)} fps` : ""}${rot && rot !== "none" ? ` (rotation ${rot})` : ""}, ${secs} s, status ${pd.processingStatus}.`;
    return show(`${facts}\n${tall && secs <= 180 ? "That meets YouTube's Short rules (vertical, 3 min or less)." : "That does NOT meet YouTube's Short rules."}\nOpen it as a Short: https://youtube.com/shorts/${id}`);
  }
  show("YouTube is still processing it. Check again in a few minutes.");
}

// Title and description that mark an upload as a Short (vertical + under 3 min + #Shorts).
function shortMeta(c, i) {
  const song = cleanNew($("shNotes").value.trim() || (sh.audio ? audioTitle(sh.file) : "")) || "New Short";
  let title = (cleanNew((c.title || "").trim()) || `${song.slice(0, 70)} (Part ${i + 1})`).slice(0, 90);
  if (!/#shorts/i.test(title)) title += " #Shorts";
  return {
    snippet: { title, description: `${songDescription(song)}\n\n#Shorts`, categoryId: sh.audio ? "10" : "22", tags: ["Shorts"] },
    status: { privacyStatus: "public", selfDeclaredMadeForKids: false },
  };
}
// blob is already metadata-free (renderShort strips it); strip again in case it isn't.
async function uploadShort(blob, c, i, onProgress) {
  await getToken(2);
  const clean = await stripMetadata(blob instanceof File ? blob : new File([blob], "short.mp4", { type: blob.type || "video/mp4" }));
  return uploadVideo(clean.file, shortMeta(c, Math.max(0, i)), onProgress);
}

// Shorts tab: render every Short, strip metadata and upload each to the channel.
$("shAllBtn").onclick = async () => {
  if (!sh.clips.length) return;
  if (!window.MediaRecorder) return alert("This browser can't record video. Update iOS to 15 or newer.");
  if (autopilotRunning || queueBusy || sh.busy) return alert("An upload is already running. Wait for it to finish.");
  const problem = signInProblem();
  if (problem) return alert(problem.replace("pick your video", "tap the button again").replace("pick the video", "tap the button again"));
  const btn = $("shAllBtn"); btn.disabled = true; sh.busy = true;
  const r = makeRenderer(sh.url); // inside the tap, so iPhone allows the sound into the recordings
  const lock = await keepAwake();
  const st = (m, k) => status("shStatus", m, k);
  const links = [];
  try {
    for (const [i, c] of sh.clips.entries()) {
      st(`Short ${i + 1} of ${sh.clips.length}: rendering… keep the app open.`);
      const raw = await renderClip(c, { r, layout: $("shLayout").value, still: shStill(c), onProgress: (p) => st(`Short ${i + 1} of ${sh.clips.length}: rendering ${p}%… keep the app open.`) });
      st(`Short ${i + 1} of ${sh.clips.length}: uploading…`);
      const v = await uploadShort(new File([raw.blob], raw.name, { type: raw.type }), c, i, (p) => st(`Short ${i + 1} of ${sh.clips.length}: uploading ${Math.round(p * 100)}%`));
      links.push(`✓ ${shortMeta(c, i).snippet.title}  https://youtu.be/${v.id}`);
    }
    st(`All done ✓ ${links.length} Shorts uploaded to ${channelName() || "your channel"}, metadata removed.\n${links.join("\n")}`, "ok");
  } catch (e) {
    st(`${links.length ? `Uploaded:\n${links.join("\n")}\n` : ""}Stopped: ${e.message}`, "err");
  } finally {
    r.close(); lock?.release?.(); sh.busy = false; btn.disabled = false;
  }
};

/* ---------------- AUTOPILOT: full video + Shorts from different parts ---------------- */
// Rendered Shorts wait in IndexedDB until uploaded, so they survive an expired sign-in or a closed app.
let dbPromise = null;
function idb() {
  dbPromise ||= new Promise((res, rej) => {
    const r = indexedDB.open("tubepilot", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("queue", { keyPath: "id" });
    r.onsuccess = () => res(r.result);
    r.onerror = () => { dbPromise = null; rej(r.error); };
  });
  return dbPromise;
}
async function qOp(mode, fn) {
  const db = await idb();
  return new Promise((res, rej) => {
    const tx = db.transaction("queue", mode);
    const req = fn(tx.objectStore("queue"));
    tx.oncomplete = () => res(req?.result); tx.onerror = () => rej(tx.error);
  });
}
const qPut = (item) => qOp("readwrite", (s) => s.put(item));
const qAll = () => qOp("readonly", (s) => s.getAll());
const qDel = (id) => qOp("readwrite", (s) => s.delete(id));

async function keepAwake() { try { return await navigator.wakeLock?.request("screen"); } catch { return null; } }
const ytLink = (id) => `<a href="https://youtu.be/${id}" target="_blank" rel="noopener">youtu.be/${id}</a>`;

function stepper(box) {
  box.hidden = false; box.innerHTML = "<h2>Progress</h2>";
  return (label) => {
    const p = document.createElement("p");
    p.className = "step"; p.textContent = "⏳ " + label;
    box.appendChild(p);
    return {
      update: (t) => (p.textContent = `⏳ ${label} ${t}`),
      done: (html = "") => (p.innerHTML = `✅ ${esc(label)} ${html}`),
      fail: (msg) => { p.className = "step err"; p.textContent = `❌ ${label}: ${msg}`; },
    };
  };
}

const au = { file: null, url: null, duration: 0, clips: [], runId: null };

$("auAuto").checked = localStorage.getItem("tp.auto") !== "off";
$("auAuto").onchange = () => localStorage.setItem("tp.auto", $("auAuto").checked ? "on" : "off");

function signInProblem() {
  if (minutesLeft() >= 30) return null;
  return auth && minutesLeft() > 0
    ? `Your Google sign-in only has ${minutesLeft()} min left. Tap the button at the top to sign in again, then pick the video.`
    : "Sign in with Google first (button above). Then pick your video.";
}

// The tap on "Choose video" is the user gesture iOS needs for sound in the recording, so the
// player is unlocked here, before the picker opens.
$("auFile").onclick = (e) => {
  if (autopilotRunning || queueBusy) { e.preventDefault(); return alert("An upload is already running. Wait for it to finish."); }
  if ($("auAuto").checked) {
    const problem = signInProblem();
    if (problem) { e.preventDefault(); return alert(problem); }
    if (!$("auNotes").value.trim() && !aiReady()) { e.preventDefault(); $("auNotes").focus(); return alert("First type one line about the video (box 1), so I can write the titles."); }
  }
  au.primed?.close();
  au.primed = window.MediaRecorder ? makeRenderer() : null;
};

$("auFile").onchange = async (e) => {
  const f = e.target.files[0];
  e.target.value = ""; // lets you pick the same video again later
  if (!f) return;
  au.file = f; au.loudFile = null;
  if (au.url) URL.revokeObjectURL(au.url);
  au.url = URL.createObjectURL(f);
  $("auReview").hidden = true; au.clips = [];
  $("auInfo").textContent = f.name;
  try {
    au.duration = await probeDuration(au.url);
    $("auInfo").textContent = `${(f.size / 1048576).toFixed(0)} MB · ${fmtTime(au.duration)}${lastProbe.w ? ` · ${lastProbe.w}×${lastProbe.h}` : ""}${lowResWarning(lastProbe.w, lastProbe.h)}`;
  } catch (err) { $("auInfo").textContent = err.message; return; }
  if (!$("auAuto").checked) { au.primed?.close(); au.primed = null; return; }
  const low = Math.min(lastProbe.w, lastProbe.h);
  if (low && low < 1080 && !confirm(`This copy of the video is only ${low}p, so YouTube would get ${low}p.\n\nTap Cancel, then pick it again in 1080p (photo picker → Options → Current, or pick it from Files). Tap OK to upload it at ${low}p anyway.`)) {
    au.primed?.close(); au.primed = null; return;
  }
  if (!(await prepare())) { au.primed?.close(); au.primed = null; return; }
  const r = au.primed;
  au.primed = null;
  if (!r) return status("auStatus", "Ready. Tap “Render & upload everything” below.", "ok");
  r.setSource(au.url);
  await runAutopilot(r);
};

/* Autopilot from an MP3 + picture: make the full video first, then the usual cut + upload. */
const am = { audio: null, image: null };
function amShowInfo() {
  $("amInfo").innerHTML = `${am.audio ? `🎵 ${esc(am.audio.name)}` : "🎵 no audio yet"}<br>${am.image ? `🖼 ${esc(am.image.name)}` : "🖼 no picture yet"}`;
}
$("amAudio").onchange = (e) => { if (e.target.files[0]) am.audio = e.target.files[0]; e.target.value = ""; amShowInfo(); };
$("amImage").onchange = (e) => { if (e.target.files[0]) am.image = e.target.files[0]; e.target.value = ""; amShowInfo(); };

$("amGo").onclick = async () => {
  if (autopilotRunning || queueBusy || am.busy) return alert("An upload is already running. Wait for it to finish.");
  if (!am.audio || !am.image) return alert("Choose your audio (MP3) and a picture first.");
  if (!window.MediaRecorder) return alert("This browser can't record video. Update iOS to 15 or newer.");
  const problem = signInProblem();
  if (problem) return alert(problem.replace("pick your video", "tap the button again").replace("pick the video", "tap the button again"));
  if (!$("auNotes").value.trim() && !aiReady()) { $("auNotes").focus(); return alert("First type one line about it (box 1), e.g. the song name, so I can write the titles."); }
  au.primed?.close(); au.primed = null;
  am.busy = true;
  const btn = $("amGo"); btn.disabled = true;
  const aurl = URL.createObjectURL(am.audio);
  const r = makeRenderer(aurl); // inside the tap: iPhone allows the sound into the recordings
  const wake = await keepAwake();
  let handedOff = false;
  try {
    $("auReview").hidden = true; au.clips = [];
    $("auStatus").scrollIntoView({ behavior: "smooth", block: "center" });
    status("auStatus", "Loading audio and picture…");
    const made = await makeAudioVideo({
      image: am.image, shape: $("amShape").value, r,
      onProgress: (t, d) => status("auStatus", `Making the full video from your audio… ${fmtTime(t)} / ${fmtTime(d)}\nIt takes as long as the audio. Keep the app open and the screen on.`),
    });
    au.file = made.file; au.loudFile = am.audio; au.duration = made.duration;
    if (au.url) URL.revokeObjectURL(au.url);
    au.url = URL.createObjectURL(made.file);
    $("auInfo").textContent = `Made from ${am.audio.name} · ${fmtTime(made.duration)}`;
    $("auCategory").value = "10";
    if (!(await prepare())) return;
    // Song titles: without AI, use the user's own line (e.g. the song name) rather than vlog-style templates.
    const track = ($("auNotes").value.trim() || audioTitle(am.audio)).replace(/[<>]/g, "").slice(0, 100);
    if (!aiReady()) $("auTitle").value = track;
    $("auDesc").value = songDescription(track);
    if (!$("auAuto").checked) return; // review first; "Render & upload everything" makes a new player
    r.setSource(au.url);
    handedOff = true;
    am.busy = false; btn.disabled = false;
    await runAutopilot(r);
  } catch (e) {
    status("auStatus", e.message, "err");
  } finally {
    if (!handedOff) r.close();
    URL.revokeObjectURL(aurl);
    wake?.release?.().catch?.(() => {});
    am.busy = false; btn.disabled = false;
  }
};

$("auPrepBtn").onclick = () => {
  if (!au.file) return alert("Pick your full-length video first.");
  prepare();
};

async function prepare() {
  const problem = signInProblem();
  if (problem) { alert(problem); return false; }
  const btn = $("auPrepBtn"); btn.disabled = true;
  const st = (m, k) => status("auStatus", m, k);
  try {
    if (!channelName()) {
      st("Checking which channel you're signed in to…");
      await loadMyChannel();
      if (!channelName()) throw new Error("Couldn't confirm your YouTube channel. Check your connection, or tap “Switch account / channel”.");
    }
    if (!au.duration) au.duration = await probeDuration(au.url);
    const count = +$("auCount").value;
    let len = +$("auLen").value;
    if (au.duration < count * len) len = Math.floor(au.duration / count);
    if (len < 8) throw new Error(`This video is too short to cut ${count} different Shorts from.`);
    const notes = stripOn() ? cleanNew($("auNotes").value.trim()) : $("auNotes").value.trim();
    if (!notes && !aiReady()) throw new Error("Describe the video in one line (box above) so I can write the titles.");
    st("Writing titles…");
    let r = null;
    if (aiReady()) {
      try { r = await aiOptimize({ notes: notes || "(no notes, judge from the frames)", url: au.url, duration: au.duration, isShort: false }); }
      catch (e) { st(`AI titles skipped: ${e.message}`, "err"); await sleep(1500); }
    }
    r = normalizeOpt(r || freeOptimize(notes || "My new video"), notes);
    $("auTitle").value = r.titles[0].title;
    $("auDesc").value = songDescription(notes.split("\n")[0].slice(0, 100) || r.titles[0].title);
    $("auTags").value = r.tags.join(", ");
    $("auTitleOpts").innerHTML = r.titles.map((t, i) => `<button class="pick" data-i="${i}">${esc(t.title)}<small>${esc(t.why)}</small></button>`).join("");
    $("auTitleOpts").querySelectorAll(".pick").forEach((b) => (b.onclick = () => ($("auTitle").value = r.titles[b.dataset.i].title)));
    au.clips = await findMoments({
      file: au.loudFile || au.file, url: au.url, duration: au.duration, len, count, notes,
      minGap: Math.max(len, au.duration / (count * 2)), // spread out across the video
      onStatus: st,
    });
    renderClipCards($("auShorts"), au.clips, { url: au.url, renderable: false });
    $("auReview").hidden = false;
    st(`Ready: the full video + ${au.clips.length} Shorts, each from a different part.${$("auAuto").checked ? " Uploading now…" : " Check the titles, then tap “Render & upload everything”."}`, "ok");
    if (!$("auAuto").checked) $("auReview").scrollIntoView({ behavior: "smooth" });
    return true;
  } catch (e) { st(e.message, "err"); return false; }
  finally { btn.disabled = false; }
}

$("auGoBtn").onclick = () => {
  if (!au.clips.length) return;
  if (!window.MediaRecorder) return alert("This browser can't record video. Update iOS to 15 or newer.");
  if (minutesLeft() < 10) return alert("Your Google sign-in has expired. Sign in again (top right), then pick the video again.");
  if (queueBusy || autopilotRunning) return alert("An upload is already running. Wait for it to finish.");
  // Inside the tap: unlock the player + audio (iOS needs this for sound).
  runAutopilot(makeRenderer(au.url));
};

async function runAutopilot(r) {
  const title = brandTitle($("auTitle").value.trim()) || "New video";
  const btn = $("auGoBtn"), prep = $("auPrepBtn");
  btn.disabled = true; prep.disabled = true;
  autopilotRunning = true; refreshQueueBanner();
  const step = stepper($("auSteps"));
  $("auSteps").scrollIntoView({ behavior: "smooth" });
  const lock = await keepAwake();
  const runId = Date.now();
  const fileKey = `${au.file.name}|${au.file.size}|${au.file.lastModified}`;
  const privacy = $("auPrivacy").value;
  const daily = $("auRelease").value === "daily" && privacy === "public"; // scheduling would make private/unlisted Shorts public
  const categoryId = $("auCategory").value;
  try {
    // Saved Shorts from an earlier attempt with this same video are replaced, never uploaded twice.
    for (const it of await qAll()) if (it.fileKey === fileKey) await qDel(it.id);
    step(`Uploading to channel: ${channelName() || "your channel"}`).done();
    const s1 = step("Removing metadata from full video");
    const clean = await stripMetadata(au.file);
    s1.done(removedText(clean));

    const s2 = step("Uploading full video");
    const fullMeta = {
      snippet: { title, description: $("auDesc").value, categoryId, tags: $("auTags").value.split(",").map((t) => t.trim()).filter(Boolean).slice(0, 30) },
      status: { privacyStatus: privacy, selfDeclaredMadeForKids: false },
    };
    const fullP = uploadVideo(clean.file, fullMeta, (p) => s2.update(`${Math.round(p * 100)}%`));
    fullP.catch(() => {}); // handled below

    // Render Shorts while the full video uploads.
    for (let i = 0; i < au.clips.length; i++) {
      const c = au.clips[i];
      const s = step(`Rendering Short ${i + 1} (${fmtTime(c.start)}–${fmtTime(c.end)})`);
      try {
        const out = await renderClip(c, { r, layout: $("auLayout").value, onProgress: (p) => s.update(`${p}%`) });
        const cleanS = await stripMetadata(new File([out.blob], out.name, { type: out.type }));
        const shortTitle = (cleanNew(c.title.trim()) || `${cleanNew(title).slice(0, 70)} (Part ${i + 1})`).slice(0, 90);
        await qPut({
          id: `${runId}-${i}`, runId, fileKey, order: i, blob: cleanS.file, name: out.name, type: out.type,
          title: /#shorts/i.test(shortTitle) ? shortTitle : `${shortTitle} #Shorts`,
          hook: c.hook || "", songDesc: $("auDesc").value.trim() || songDescription(title), tags: fullMeta.snippet.tags, categoryId, privacy,
          publishAt: daily ? new Date(Date.now() + (i + 1) * 864e5).toISOString() : null,
        });
        s.done("(saved, waiting to upload)");
      } catch (e) { s.fail(e.message); }
    }
    r.close();

    try {
      const full = await fullP;
      localStorage.setItem(`tp.full.${runId}`, full.id);
      s2.done(ytLink(full.id));
    } catch (e) {
      s2.fail(e.message);
      step("Shorts are saved on this phone. Tap “Upload waiting Shorts” to send them without a link, or tap step 2 again to retry everything (they won't be duplicated)").fail("full video not uploaded");
      return;
    }
    await uploadQueuedShorts(step, runId);
    step("All done. If videos show “Private (locked)”, see README → API audit").done();
  } catch (e) {
    step("Stopped").fail(e.message);
  } finally {
    lock?.release?.(); r.close();
    autopilotRunning = false;
    btn.disabled = false; prep.disabled = false;
    refreshQueueBanner();
  }
}

let queueBusy = false, autopilotRunning = false;
const removedText = (c) => (c.stripped ? `<div class="removed">Removed: ${c.removed.map(esc).join(" · ")}</div>` : "(not MP4/MOV, uploaded as is)");

async function uploadQueuedShorts(step, runId = null) {
  if (queueBusy) { step("Another upload is already running").fail("wait for it to finish"); return; }
  queueBusy = true;
  try {
  const items = (await qAll())
    .filter((it) => runId == null || it.runId === runId)
    .sort((a, b) => a.runId - b.runId || a.order - b.order);
  for (const it of items) {
    const s = step(`Uploading Short: ${it.title}`);
    try {
      await getToken(2);
      const fullId = localStorage.getItem(`tp.full.${it.runId}`);
      const description = [it.songDesc || it.hook, fullId && `Full video 👉 https://youtu.be/${fullId}`, "#Shorts"].filter(Boolean).join("\n\n");
      const later = it.privacy === "public" && it.publishAt && new Date(it.publishAt) - Date.now() > 15 * 60000;
      const status = later
        ? { privacyStatus: "private", publishAt: it.publishAt, selfDeclaredMadeForKids: false }
        : { privacyStatus: it.privacy, selfDeclaredMadeForKids: false };
      const file = it.blob instanceof File ? it.blob : new File([it.blob], it.name, { type: it.type });
      const v = await uploadVideo(file, { snippet: { title: it.title, description, tags: it.tags, categoryId: it.categoryId }, status }, (p) => s.update(`${Math.round(p * 100)}%`));
      await qDel(it.id);
      s.done(ytLink(v.id) + (later ? ` · goes live ${new Date(it.publishAt).toLocaleDateString()}` : ""));
    } catch (e) { s.fail(`${e.message} (kept on this phone; tap “Upload waiting Shorts” to retry)`); }
  }
  } finally { queueBusy = false; }
  refreshQueueBanner();
}

async function refreshQueueBanner() {
  let n = 0;
  try { n = (await qAll()).length; } catch {}
  const b = $("auQueue");
  b.hidden = !n || autopilotRunning;
  if (b.hidden) return;
  b.innerHTML = `📦 <b>${n} Short${n > 1 ? "s" : ""} waiting to upload</b> (saved on this phone)<br>
    <button class="small primary" id="auQueueGo">Upload waiting Shorts</button>
    <button class="small" id="auQueueClear">Delete them</button>`;
  $("auQueueGo").onclick = async () => {
    if (minutesLeft() < 2) return signIn();
    if (queueBusy || autopilotRunning) return alert("An upload is already running. Wait for it to finish.");
    $("auQueueGo").disabled = true;
    const lock = await keepAwake();
    try { await uploadQueuedShorts(stepper($("auSteps"))); } finally { lock?.release?.(); }
  };
  $("auQueueClear").onclick = async () => {
    if (!confirm("Delete the waiting Shorts from this phone?")) return;
    for (const it of await qAll()) await qDel(it.id);
    refreshQueueBanner();
  };
}

/* ---------------- COUNCIL ---------------- */
const ADVISORS = [
  { name: "The Contrarian", style: "Actively looks for what's wrong, what's missing, what will fail. Assumes the idea has a fatal flaw and tries to find it. Not a pessimist: the friend who saves you from a bad deal by asking the questions you're avoiding." },
  { name: "The First Principles Thinker", style: "Ignores the surface-level question and asks what we're actually trying to solve. Strips away assumptions and rebuilds the problem from the ground up. Will say 'you're asking the wrong question' when that's true." },
  { name: "The Expansionist", style: "Looks for upside everyone else is missing. What could be bigger? What adjacent opportunity is hiding? Doesn't care about risk; cares about what happens if this works even better than expected." },
  { name: "The Outsider", style: "Has zero context about the creator or their field. Responds purely to what's in front of them, like a random viewer scrolling past. Catches the curse of knowledge: things obvious to the creator but confusing to everyone else." },
  { name: "The Executor", style: "Only cares whether this can actually be done and the fastest path to doing it. Looks at every idea through 'OK, but what do you do Monday morning?' If an idea has no clear first step, says so." },
];

$("coPreset").onchange = (e) => { if (e.target.value) $("coQuestion").value = e.target.value + "\n\n"; };

function shuffle(a) { a = [...a]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }

async function runCouncil(question) {
  const out = $("coOut");
  const framed = [
    question,
    channelContext() && `\nCreator's channel:\n${channelContext()}`,
    $("coUseStats").checked && ch.summary && `\nChannel numbers:\n${ch.summary}`,
    "\nPlatform: YouTube. The creator wants more subscribers, views and watch time.",
  ].filter(Boolean).join("\n");

  out.innerHTML = `<div class="card"><h2>Advisors</h2><div id="coAdv"></div></div>`;
  status("coStatus", "Step 1 of 3: five advisors are thinking independently…");
  const advBox = $("coAdv");
  const responses = await Promise.all(ADVISORS.map(async (a) => {
    const det = document.createElement("details");
    det.innerHTML = `<summary>${a.name} · thinking…</summary>`;
    advBox.appendChild(det);
    try {
      const text = await ai({
        system: `You are ${a.name} on an LLM Council.\n\nYour thinking style: ${a.style}`,
        content: `A YouTube creator has brought this question to the council:\n\n---\n${framed}\n---\n\nRespond from your perspective. Be direct and specific. Don't hedge or try to be balanced. Lean fully into your assigned angle. The other advisors will cover the angles you're not covering.\n\nKeep your response between 150-300 words. No preamble. Go straight into your analysis.`,
        maxTokens: 4000,
      });
      det.innerHTML = `<summary>${a.name} ✓</summary>${md(text)}`;
      return { advisor: a.name, text };
    } catch (e) {
      det.innerHTML = `<summary>${a.name} ✗</summary><p class="status err">${esc(e.message)}</p>`;
      return { advisor: a.name, text: null, error: e.message };
    }
  }));
  const ok = responses.filter((r) => r.text);
  if (ok.length < 3) throw new Error(`Only ${ok.length} advisors answered: ${responses.find((r) => r.error)?.error || ""}`);

  status("coStatus", "Step 2 of 3: anonymous peer review…");
  const letters = "ABCDE";
  const anon = shuffle(ok).map((r, i) => ({ ...r, letter: letters[i] }));
  const anonText = anon.map((r) => `**Response ${r.letter}:**\n${r.text}`).join("\n\n");
  out.insertAdjacentHTML("beforeend", `<div class="card"><h2>Peer reviews</h2><p class="hint">Reviewers saw responses as letters only.</p><div id="coRev"></div></div>`);
  const revBox = $("coRev");
  const reviews = await Promise.all(ok.map(async (_, i) => {
    const det = document.createElement("details");
    det.innerHTML = `<summary>Reviewer ${i + 1} · reading…</summary>`;
    revBox.appendChild(det);
    try {
      const text = await ai({
        system: "You review the outputs of an LLM Council.",
        content: `${ok.length} advisors independently answered this question:\n\n---\n${framed}\n---\n\nHere are their anonymized responses:\n\n${anonText}\n\nAnswer these three questions. Be specific. Reference responses by letter.\n\n1. Which response is the strongest? Why?\n2. Which response has the biggest blind spot? What is it missing?\n3. What did ALL responses miss that the council should consider?\n\nKeep your review under 200 words. Be direct.`,
        maxTokens: 3000,
        effort: "low",
      });
      det.innerHTML = `<summary>Reviewer ${i + 1} ✓</summary>${md(text)}`;
      return text;
    } catch (e) {
      det.innerHTML = `<summary>Reviewer ${i + 1} ✗</summary><p class="status err">${esc(e.message)}</p>`;
      return null;
    }
  }));
  const key = anon.map((r) => `Response ${r.letter} = ${r.advisor}`).join("; ");

  status("coStatus", "Step 3 of 3: the chairman is writing the verdict…");
  const verdict = await ai({
    system: "You are the Chairman of an LLM Council. Your job is to synthesize the work of the advisors and their peer reviews into a final verdict.",
    content: `The question brought to the council:\n---\n${framed}\n---\n\nADVISOR RESPONSES:\n\n${ok.map((r) => `**${r.advisor}:**\n${r.text}`).join("\n\n")}\n\nPEER REVIEWS (letters map as: ${key}):\n\n${reviews.filter(Boolean).map((r, i) => `Review ${i + 1}:\n${r}`).join("\n\n")}\n\nProduce the council verdict using this exact structure:\n\n## Where the Council Agrees\n## Where the Council Clashes\n## Blind Spots the Council Caught\n## The Recommendation\n## The One Thing to Do First\n\nBe direct. Don't hedge. Give a real answer, not "it depends". Keep it readable on a phone.`,
    maxTokens: 8000,
    effort: "high",
  });
  out.insertAdjacentHTML("afterbegin", `<div class="card verdict"><h2>🏛 Council verdict</h2>${md(verdict)}<button class="small" id="coSave">💾 Save report</button></div>`);
  $("coSave").onclick = () => {
    const html = `<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Council report</title><style>body{font-family:system-ui;max-width:720px;margin:auto;padding:16px;line-height:1.5}details{border:1px solid #ddd;border-radius:8px;padding:8px;margin:8px 0}</style><h1>Council report</h1><p><b>Question:</b></p>${md(framed)}<h2>Verdict</h2>${md(verdict)}<h2>Advisors</h2>${ok.map((r) => `<details><summary>${r.advisor}</summary>${md(r.text)}</details>`).join("")}<h2>Peer reviews</h2><p>${esc(key)}</p>${reviews.filter(Boolean).map((r, i) => `<details><summary>Review ${i + 1}</summary>${md(r)}</details>`).join("")}<p><small>${new Date().toLocaleString()}</small></p>`;
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    a.download = `council-report-${Date.now()}.html`;
    a.click();
  };
  status("coStatus", "Done ✓", "ok");
}

$("coRunBtn").onclick = async () => {
  const q = $("coQuestion").value.trim();
  if (!q) return alert("Type a question for the council.");
  if (!aiReady()) { showTab("settings"); return alert("The council needs a Claude API key (Settings)."); }
  const btn = $("coRunBtn"); btn.disabled = true;
  try { await runCouncil(q); window.scrollTo(0, 0); }
  catch (e) { status("coStatus", e.message, "err"); }
  finally { btn.disabled = false; }
};

/* ---------------- CHANNEL ---------------- */
const ch = { summary: "" };
const isoDur = (d) => { const m = d.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/) || []; return (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0); };
const ymd = (d) => d.toISOString().slice(0, 10);

/* ---------------- CLEAN UP TITLES: remove artist names, keep the song name ---------------- */
const NOT_ARTIST = /^(part|pt\.?|remix|version|live|sped|slowed|instrumental|official|lyrics?|visuali[sz]er|music video|audio|extended|acoustic)\b/i;
// Splits off a trailing " - Channel Name" / " | Channel Name" so it is never mistaken for "Artist – Song".
function splitBrand(title) {
  const brand = channelName();
  if (!brand) return [String(title), ""];
  const m = String(title).match(new RegExp(`\\s*[-–—|]\\s*${brand.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "i"));
  return m ? [String(title).slice(0, m.index), ` - ${brand}`] : [String(title), ""];
}
function stripArtists(title) {
  const [core, suffix] = splitBrand(title);
  return (stripArtistsCore(core) + suffix).slice(0, 100);
}
// Release-status tags that don't belong in the title: (Unofficial Release), [Unreleased], (Leak), (Snippet)…
const STATUS_TAG = /\s*[(\[]\s*(?:unofficial|un-?released|leak(?:ed)?|snippet|fan[\s-]?made|not official|ai(?:[\s-]generated)?)\b[^)\]]*[)\]]/gi;
function stripArtistsCore(title) {
  let t = String(title).replace(STATUS_TAG, "");
  // "Artist – Song" / "Artist x Artist - Song" / "Drake Ft M Huncho - Song": keep the part after the first dash,
  // unless that part is clearly not a song name ("Song - Part 2", "Song - Remix").
  const m = t.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  if (m && !NOT_ARTIST.test(m[2].trim())) t = m[2];
  t = t.replace(/\s*[(\[]\s*(?:ft|feat|featuring|prod|produced)\b\.?[^)\]]*[)\]]/gi, ""); // (ft. X) [feat. X] (prod. X)
  t = t.replace(/\s+(?:prod\.?|produced)\s+(?:by\s+)?[^(\[|#]*?(?=\s*[(\[|#]|$)/gi, ""); // prod. X / produced by X
  t = t.replace(/\s+(?:ft|feat|featuring)\b\.?\s+[^(\[|#]*?(?=\s*[(\[|#]|$)/gi, ""); // ft. X & Y (to the end or a bracket)
  t = t.replace(/[<>]/g, "").replace(/\s{2,}/g, " ").replace(/^[\s\-–—|:]+|[\s\-–—|:]+$/g, "").trim();
  return t || String(title).trim();
}

// Artist names a title credits: the part before "Artist – Song" plus any "ft. X & Y".
function artistsIn(title) {
  title = splitBrand(title)[0];
  const names = [];
  const split = (str) => str.split(/\s+(?:x|&|and|ft|feat|featuring|with)\.?\s+|\s*,\s*|\s+&\s+/i);
  const m = String(title).match(/^(.+?)\s+[-–—]\s+(.+)$/);
  if (m && !NOT_ARTIST.test(m[2].trim())) names.push(...split(m[1]));
  for (const f of String(title).matchAll(/\b(?:ft|feat|featuring)\b\.?\s+([^()\[\]|#–—]+?)(?=\s*[()\[\]|#–—]|\s+-\s|$)/gi)) names.push(...split(f[1]));
  return names.map((n) => n.replace(/^(?:ft|feat|featuring)\b\.?\s*/i, "").trim()).filter((n) => n.length >= 3 && n.length <= 40);
}
const reEsc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Removes artist names from a description, keeping everything else (links, "Subscribe", hashtags for the song).
function cleanDescription(desc, oldTitle, newTitle, names) {
  let d = String(desc || "");
  if (oldTitle && oldTitle !== newTitle) d = d.split(oldTitle).join(newTitle);
  const sorted = [...new Set(names)].sort((a, b) => b.length - a.length);
  for (const n of sorted) {
    const name = reEsc(n).replace(/\\? /g, "\\s*");
    d = d.replace(new RegExp(`#${name}\\b`, "gi"), "");
    d = d.replace(new RegExp(`[(\\[]\\s*(?:ft|feat|featuring)\\b\\.?\\s*${name}\\s*[)\\]]`, "gi"), "");
    d = d.replace(new RegExp(`(?:\\s*(?:ft|feat|featuring|prod|produced\\s+by|produced|by)\\b\\.?|\\s+x|\\s*&|\\s*,)?\\s*\\b${name}\\b(?:'s)?(?:\\s*[-–—:]\\s*)?`, "gi"), " ");
  }
  return d.split("\n").map((l) => l
      .replace(/[(\[]\s*(?:ft|feat|featuring|prod|produced(?:\s+by)?)?\.?\s*[)\]]/gi, "")
      .replace(/\s+(?:ft|feat|featuring|prod|produced(?:\s+by)?|by)\.?\s*(?=$|[)\]|])/gi, "")
      .replace(/\s*[-–—:|,&]\s*$/, "")
      .replace(/^\s*(?:[-–—:|,&]\s*|(?:x|ft|feat|and|with)\.?\s+)+/i, "")
      .replace(/\s+([,.!?)])/g, "$1")
      .replace(/[ \t]{2,}/g, " ").trim())
    .filter((l, i, a) => !(l === "" && a[i - 1] === ""))
    .filter((l) => !/^[\s\-–—:|,&x.]+$/i.test(l) || l === "")
    .join("\n").trim();
}

const rn = { rows: [] }; // {id, snippet, old, title, oldDesc, desc, tick}
const hasEditScope = () => (auth?.scope || "").split(" ").includes("https://www.googleapis.com/auth/youtube");

function rnRender() {
  const changed = rn.rows.filter((r) => r.title !== r.old || r.desc !== r.oldDesc);
  $("rnTools").hidden = !rn.rows.length;
  $("rnGoBtn").hidden = !changed.length;
  $("rnList").innerHTML = changed.length
    ? `<p class="hint">${changed.length} of ${rn.rows.length} videos have an artist name to remove (title or description). Edit any title below, untick ones to leave alone.</p>` +
      changed.map((r) => `<div class="rnrow"><label class="check"><input type="checkbox" data-id="${r.id}" ${r.tick ? "checked" : ""}> <s>${esc(r.old)}</s></label><input data-id="${r.id}" maxlength="100" value="${esc(r.title)}">${r.desc !== r.oldDesc ? `<details><summary>Description: artist names removed (tap to check)</summary><textarea data-id="${r.id}" rows="5">${esc(r.desc)}</textarea></details>` : ""}</div>`).join("")
    : rn.rows.length ? `<p class="hint">All ${rn.rows.length} titles look clean already ✓</p>` : "";
  $("rnList").querySelectorAll("input[type=checkbox]").forEach((c) => (c.onchange = () => (rn.rows.find((r) => r.id === c.dataset.id).tick = c.checked)));
  $("rnList").querySelectorAll("input:not([type])").forEach((i) => (i.oninput = () => (rn.rows.find((r) => r.id === i.dataset.id).title = i.value)));
  $("rnList").querySelectorAll("textarea").forEach((i) => (i.oninput = () => (rn.rows.find((r) => r.id === i.dataset.id).desc = i.value)));
}

$("rnLoadBtn").onclick = async () => {
  if (!hasEditScope()) {
    if (confirm("Renaming needs one more permission: “manage your YouTube videos”. Sign in again now and allow it (tick every box Google shows)?")) signIn(true);
    return;
  }
  const btn = $("rnLoadBtn"); btn.disabled = true;
  try {
    status("rnStatus", "Loading your videos…");
    rn.rows = (await loadAllVideos()).map((it) => ({ id: it.id, snippet: it.snippet, old: it.snippet.title, title: removeNames(stripArtists(removeNames(it.snippet.title))), oldDesc: it.snippet.description || "", tick: true }));
    // Names credited anywhere on the channel are removed from every description.
    const names = [...rn.rows.flatMap((r) => artistsIn(r.old)), ...blockedNames()];
    rn.rows.forEach((r) => (r.desc = cleanDescription(r.oldDesc, r.old, r.title, names)));
    status("rnStatus", "");
    rnRender();
  } catch (e) { status("rnStatus", e.message, "err"); }
  finally { btn.disabled = false; }
};

// Every video on the channel (newest first), with its snippet.
async function loadAllVideos() {
  const c = (await gapi("https://www.googleapis.com/youtube/v3/channels?part=contentDetails&mine=true")).items?.[0];
  if (!c) throw new Error("No YouTube channel on this Google account.");
  const ids = [];
  let page = "";
  do {
    const pl = await gapi(`https://www.googleapis.com/youtube/v3/playlistItems?part=contentDetails&maxResults=50&playlistId=${c.contentDetails.relatedPlaylists.uploads}${page ? `&pageToken=${page}` : ""}`);
    ids.push(...(pl.items || []).map((i) => i.contentDetails.videoId));
    page = pl.nextPageToken;
  } while (page && ids.length < 1000);
  const out = [];
  for (let i = 0; i < ids.length; i += 50) {
    const v = await gapi(`https://www.googleapis.com/youtube/v3/videos?part=snippet&id=${ids.slice(i, i + 50).join(",")}`);
    out.push(...(v.items || []));
  }
  return out;
}

/* ---------------- NEW THUMBNAILS: artwork drawn by the app (or your pictures) + song title + brand ---------------- */
const TH_STYLES = ["night", "gold", "neon", "smoke"];
const TH_ACCENT = { night: "#ffb347", gold: "#f5c542", neon: "#ff3df2", smoke: "#9fd3ff" };
function rng(seedStr) {
  let h = 1779033703 ^ seedStr.length;
  for (const ch of seedStr) { h = Math.imul(h ^ ch.charCodeAt(0), 3432918353); h = (h << 13) | (h >>> 19); }
  return () => { h = Math.imul(h ^ (h >>> 16), 2246822507); h = Math.imul(h ^ (h >>> 13), 3266489909); return ((h ^= h >>> 16) >>> 0) / 4294967296; };
}
function hexA(hex, a) {
  const n = parseInt(hex.replace("#", "").padEnd(6, "0").slice(0, 6), 16) || 0xffffff;
  return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`;
}
function drawBackground(ctx, W, H, style, accent, R) {
  if (style === "night") {
    const g = ctx.createLinearGradient(0, 0, 0, H);
    g.addColorStop(0, "#05060f"); g.addColorStop(0.55, "#16123a"); g.addColorStop(1, hexA(accent, 0.55));
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
    const m = ctx.createRadialGradient(W * (0.15 + R() * 0.7), H * 0.22, 5, W * 0.5, H * 0.22, W * 0.5);
    m.addColorStop(0, hexA(accent, 0.35)); m.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = m; ctx.fillRect(0, 0, W, H);
    for (let i = 0; i < 40; i++) { ctx.fillStyle = `rgba(255,255,255,${0.2 + R() * 0.6})`; ctx.fillRect(R() * W, R() * H * 0.45, 2, 2); }
    for (let layer = 0; layer < 2; layer++) {
      let x = -20;
      while (x < W) {
        const bw = 40 + R() * 90, bh = H * (layer ? 0.25 + R() * 0.35 : 0.15 + R() * 0.25);
        ctx.fillStyle = layer ? "#07070f" : "#12102a";
        ctx.fillRect(x, H - bh, bw, bh);
        if (layer) for (let wy = H - bh + 10; wy < H - 8; wy += 14) for (let wx = x + 6; wx < x + bw - 8; wx += 12)
          if (R() < 0.3) { ctx.fillStyle = hexA(R() < 0.8 ? "#ffd27a" : accent, 0.55 + R() * 0.4); ctx.fillRect(wx, wy, 5, 7); }
        x += bw + R() * 8;
      }
    }
    ctx.globalCompositeOperation = "lighter";
    for (let i = 0; i < 18; i++) {
      const x = R() * W, y = H * (0.55 + R() * 0.45), r = 8 + R() * 30;
      const b = ctx.createRadialGradient(x, y, 0, x, y, r);
      b.addColorStop(0, hexA(R() < 0.5 ? accent : "#ffcf8a", 0.35)); b.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = b; ctx.fillRect(x - r, y - r, r * 2, r * 2);
    }
    ctx.globalCompositeOperation = "source-over";
  } else if (style === "gold") {
    const g = ctx.createRadialGradient(W * 0.5, H * 0.45, 30, W * 0.5, H * 0.5, W * 0.75);
    g.addColorStop(0, "#2a2112"); g.addColorStop(1, "#050403");
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
    for (let i = 0; i < 7; i++) {
      const y = R() * H, lg = ctx.createLinearGradient(0, y - 200, W, y + 200);
      lg.addColorStop(0, "rgba(0,0,0,0)"); lg.addColorStop(0.5, hexA(accent, 0.12 + R() * 0.18)); lg.addColorStop(1, "rgba(0,0,0,0)");
      ctx.save(); ctx.translate(W / 2, H / 2); ctx.rotate(-0.5 + R() * 0.3); ctx.translate(-W / 2, -H / 2);
      ctx.fillStyle = lg; ctx.fillRect(-W, y - 30 - R() * 60, W * 3, 20 + R() * 90); ctx.restore();
    }
    for (let i = 0; i < 120; i++) { ctx.fillStyle = hexA(accent, R() * 0.8); const r = R() * 2.5; ctx.beginPath(); ctx.arc(R() * W, R() * H, r, 0, 7); ctx.fill(); }
  } else if (style === "neon") {
    ctx.fillStyle = "#07020f"; ctx.fillRect(0, 0, W, H);
    ctx.strokeStyle = hexA("#7a3cff", 0.35); ctx.lineWidth = 2;
    for (let i = -12; i <= 12; i++) { ctx.beginPath(); ctx.moveTo(W / 2 + i * 30, H * 0.62); ctx.lineTo(W / 2 + i * 160, H); ctx.stroke(); }
    for (let k = 0; k < 7; k++) { const y = H * 0.62 + Math.pow(k / 6, 2) * H * 0.38; ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke(); }
    const sx = W * (0.3 + R() * 0.4), sy = H * 0.48, sr = 150 + R() * 60;
    const sun = ctx.createLinearGradient(0, sy - sr, 0, sy + sr);
    sun.addColorStop(0, accent); sun.addColorStop(1, "#ff8a00");
    ctx.save(); ctx.beginPath(); ctx.rect(0, 0, W, H * 0.62); ctx.clip();
    ctx.shadowColor = accent; ctx.shadowBlur = 60; ctx.fillStyle = sun; ctx.beginPath(); ctx.arc(sx, sy, sr, 0, 7); ctx.fill(); ctx.restore();
    ctx.shadowBlur = 0;
  } else {
    ctx.fillStyle = "#06070a"; ctx.fillRect(0, 0, W, H);
    for (let i = 0; i < 26; i++) {
      const x = R() * W, y = R() * H, r = 120 + R() * 320;
      const b = ctx.createRadialGradient(x, y, 0, x, y, r);
      b.addColorStop(0, hexA(R() < 0.6 ? accent : "#ffffff", 0.05 + R() * 0.12)); b.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = b; ctx.fillRect(0, 0, W, H);
    }
  }
}
function drawPicture(ctx, W, H, img) {
  const iw = img.naturalWidth || img.width, ih = img.naturalHeight || img.height, s = Math.max(W / iw, H / ih);
  ctx.drawImage(img, (W - iw * s) / 2, (H - ih * s) / 2, iw * s, ih * s);
  const g = ctx.createLinearGradient(0, 0, 0, H);
  g.addColorStop(0, "rgba(0,0,0,.15)"); g.addColorStop(1, "rgba(0,0,0,.7)");
  ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
}
function drawBrandThumb(canvas, { text, style, accent, img, brand, seed }) {
  const W = 1280, H = 720;
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext("2d");
  const R = rng(seed || text);
  if (img) drawPicture(ctx, W, H, img); else drawBackground(ctx, W, H, style, accent, R);
  // Song title: big, bold, outlined, up to 3 lines.
  const words = String(text || "").toUpperCase().trim();
  let size = 150, lines;
  ctx.textAlign = "center"; ctx.lineJoin = "round";
  do { ctx.font = `900 ${size}px -apple-system, "Helvetica Neue", Impact, sans-serif`; lines = wrap(ctx, words, W - 140); size -= 6; }
  while ((lines.length > 3 || lines.some((l) => ctx.measureText(l).width > W - 100)) && size > 50);
  size += 6;
  const lh = size * 1.02, top = H / 2 - (lines.length * lh) / 2 + size * 0.78 - (brand ? 20 : 0);
  lines.forEach((l, i) => {
    const y = top + i * lh;
    ctx.lineWidth = size / 7; ctx.strokeStyle = "#000"; ctx.strokeText(l, W / 2, y);
    ctx.fillStyle = i === lines.length - 1 && lines.length > 1 ? accent : "#fff"; ctx.fillText(l, W / 2, y);
  });
  if (brand) {
    ctx.font = `800 40px -apple-system, "Helvetica Neue", sans-serif`;
    const t = brand.toUpperCase(), tw = ctx.measureText(t).width + 48, x = (W - tw) / 2, y = H - 92;
    ctx.fillStyle = "rgba(0,0,0,.65)"; ctx.beginPath(); ctx.roundRect ? ctx.roundRect(x, y, tw, 60, 30) : ctx.rect(x, y, tw, 60); ctx.fill();
    ctx.strokeStyle = accent; ctx.lineWidth = 3; ctx.stroke();
    ctx.fillStyle = "#fff"; ctx.fillText(t, W / 2, y + 44);
  }
}

const th = { rows: [], pics: [] }; // rows: {id, title, text, style, accent, tick, thumbUrl}
const songName = (title) => removeNames(stripArtistsCore(splitBrand(title)[0]).replace(/\s*[|]\s*[^|]*$/, "").replace(/#\w+/g, "").replace(/\s*[(\[](?:official\s+)?(?:music video|audio|lyrics?|visuali[sz]er)[)\]]/gi, "").replace(/\s{2,}/g, " ").trim());
$("thStyle").onchange = () => { $("thPicBtn").hidden = $("thStyle").value !== "pic"; if (th.rows.length) thRestyle(); };
$("thBrand").onchange = () => th.rows.length && thRender();
$("thPic").onchange = async (e) => {
  const files = [...e.target.files]; e.target.value = "";
  th.pics = [];
  for (const f of files.slice(0, 20)) { try { th.pics.push(await loadPicture(f)); } catch (err) { alert(err.message); } }
  if (th.rows.length) thRender();
};
function thRestyle() {
  const st = $("thStyle").value;
  th.rows.forEach((r, i) => { r.style = st === "mix" || st === "pic" ? TH_STYLES[i % TH_STYLES.length] : st; r.accent = TH_ACCENT[r.style]; });
  thRender();
}
function thRender() {
  const brand = $("thBrand").checked ? channelName() || "" : "";
  const usePic = $("thStyle").value === "pic" && th.pics.length;
  $("thTools").hidden = $("thGoBtn").hidden = !th.rows.length;
  $("thList").innerHTML = `<p class="hint">${th.rows.length} videos. Edit the text under any thumbnail; untick ones to keep as they are.</p>` + th.rows.map((r) => `
    <div class="throw"><label class="check"><input type="checkbox" data-id="${r.id}" ${r.tick ? "checked" : ""}> ${esc(r.title)}</label>
      <div class="thpair"><figure>${r.thumbUrl ? `<img src="${esc(r.thumbUrl)}" alt="">` : ""}<figcaption>now</figcaption></figure><figure><canvas data-id="${r.id}"></canvas><figcaption>new</figcaption></figure></div>
      <input data-id="${r.id}" maxlength="60" value="${esc(r.text)}"></div>`).join("");
  th.rows.forEach((r, i) => {
    const c = $("thList").querySelector(`canvas[data-id="${r.id}"]`);
    r.draw = () => drawBrandThumb(c, { text: r.text, style: r.style, accent: r.accent, img: usePic ? th.pics[i % th.pics.length] : null, brand, seed: r.id });
    r.draw();
  });
  $("thList").querySelectorAll("input[type=checkbox]").forEach((c) => (c.onchange = () => (th.rows.find((r) => r.id === c.dataset.id).tick = c.checked)));
  $("thList").querySelectorAll("input:not([type])").forEach((i) => (i.oninput = () => { const r = th.rows.find((x) => x.id === i.dataset.id); r.text = i.value; r.draw(); }));
}

$("thLoadBtn").onclick = async () => {
  if ($("thStyle").value === "pic" && !th.pics.length) return alert("Choose your picture(s) first, or pick a background the app draws.");
  const btn = $("thLoadBtn"); btn.disabled = true;
  try {
    status("thStatus", "Loading your videos…");
    const vids = await loadAllVideos();
    th.rows = vids.map((v) => ({
      id: v.id, title: v.snippet.title, text: songName(v.snippet.title) || v.snippet.title,
      thumbUrl: v.snippet.thumbnails?.medium?.url || v.snippet.thumbnails?.default?.url || "",
      tick: !/#shorts/i.test(v.snippet.title + " " + (v.snippet.description || "")), // Shorts don't show custom thumbnails in the Shorts feed
    }));
    thRestyle();
    $("thAIBtn").hidden = false;
    status("thStatus", "Thumbnails ready ✓ Check them, then tap Replace. Shorts are unticked (YouTube shows a frame for those in the Shorts feed).", "ok");
  } catch (e) { status("thStatus", e.message, "err"); }
  finally { btn.disabled = false; }
};
$("thAllBtn").onclick = () => { th.rows.forEach((r) => (r.tick = true)); thRender(); };
$("thNoneBtn").onclick = () => { th.rows.forEach((r) => (r.tick = false)); thRender(); };

$("thAIBtn").onclick = async () => {
  if (!aiReady()) return alert("Add your Claude API key in Settings to use AI. The thumbnails above already work without it.");
  const btn = $("thAIBtn"); btn.disabled = true;
  try {
    const keepPics = $("thStyle").value === "pic";
    for (let i = 0; i < th.rows.length; i += 25) {
      const batch = th.rows.slice(i, i + 25);
      status("thStatus", `AI is designing thumbnails… ${Math.min(i + 25, th.rows.length)} / ${th.rows.length}`);
      const out = await ai({
        system: `You design YouTube thumbnails for a music channel (${settings.niche || "UK rap"}). For each song, pick a background style that fits its mood (night = city at night, gold = luxury/money, neon = energetic/late-night, smoke = dark/moody/spiritual), an accent colour as #rrggbb, and big thumbnail text of 1-4 words: the song name or a shorter punchy version of it. Never include any artist or person's name. Return one design per song, same order.`,
        content: [{ type: "text", text: JSON.stringify(batch.map((r) => r.text)) }],
        schema: { type: "object", properties: { designs: arr({ type: "object", properties: { style: { type: "string", enum: TH_STYLES }, accent: str, text: str }, required: ["style", "accent", "text"], additionalProperties: false }) }, required: ["designs"], additionalProperties: false },
        effort: "low",
      });
      if (!Array.isArray(out.designs) || out.designs.length !== batch.length) throw new Error("AI returned the wrong number of designs. Try again.");
      batch.forEach((r, k) => {
        const d = out.designs[k];
        if (!keepPics && TH_STYLES.includes(d.style)) r.style = d.style;
        if (/^#[0-9a-f]{6}$/i.test(d.accent)) r.accent = d.accent;
        if (d.text?.trim()) r.text = d.text.replace(/[<>]/g, " ").replace(/\s{2,}/g, " ").trim().slice(0, 60);
      });
    }
    thRender();
    status("thStatus", "AI designs ready ✓ Check them, then tap Replace.", "ok");
  } catch (e) { status("thStatus", e.message, "err"); }
  finally { btn.disabled = false; }
};

$("thGoBtn").onclick = async () => {
  const todo = th.rows.filter((r) => r.tick);
  if (!todo.length) return alert("Nothing ticked.");
  if (!confirm(`Replace the thumbnails of ${todo.length} video${todo.length > 1 ? "s" : ""} on ${channelName() || "your channel"}?`)) return;
  const btn = $("thGoBtn"); btn.disabled = true;
  let ok = 0;
  const fails = [];
  try {
    for (const [i, r] of todo.entries()) {
      status("thStatus", `Replacing ${i + 1} of ${todo.length}: ${r.title}`);
      try {
        await getToken(2);
        const c = $("thList").querySelector(`canvas[data-id="${r.id}"]`);
        let q = 0.9, blob;
        do { blob = await new Promise((res) => c.toBlob(res, "image/jpeg", q)); q -= 0.1; } while (blob.size > 2e6 && q > 0.4);
        await setThumbnail(r.id, blob);
        r.tick = false; ok++;
        const img = $("thList").querySelector(`input[type=checkbox][data-id="${r.id}"]`)?.closest(".throw")?.querySelector("img");
        if (img) img.src = c.toDataURL("image/jpeg", 0.6);
      } catch (e) {
        if (/permission|verif|forbidden/i.test(e.message)) { fails.push("Your channel can't use custom thumbnails yet. Verify it with your phone number at youtube.com/verify, then try again."); break; }
        fails.push(`${r.title}: ${e.message}`);
        if (/quota/i.test(e.message)) { fails.push("YouTube's daily limit reached. Tap Replace again tomorrow for the rest."); break; }
        if (/sign in/i.test(e.message)) break;
      }
    }
  } finally { btn.disabled = false; }
  $("thList").querySelectorAll("input[type=checkbox]").forEach((c) => (c.checked = th.rows.find((r) => r.id === c.dataset.id).tick));
  status("thStatus", `Replaced ${ok} of ${todo.length} ✓${fails.length ? `\nNot replaced:\n${fails.join("\n")}` : ""}${ok ? "\nYouTube can take a few minutes to show new thumbnails." : ""}`, fails.length ? "err" : "ok");
};

$("rnAllBtn").onclick = () => { rn.rows.forEach((r) => (r.tick = true)); rnRender(); };
$("rnNoneBtn").onclick = () => { rn.rows.forEach((r) => (r.tick = false)); rnRender(); };

$("rnAIBtn").onclick = async () => {
  if (!aiReady()) return alert("Add your Claude API key in Settings to use AI. The free cleaner above already works without it.");
  const btn = $("rnAIBtn"); btn.disabled = true;
  try {
    status("rnStatus", "AI is cleaning the titles…");
    const all = { titles: [], descriptions: [] };
    for (let i = 0; i < rn.rows.length; i += 10) {
    const batch = rn.rows.slice(i, i + 10);
    status("rnStatus", `AI is cleaning titles and descriptions… ${Math.min(i + 10, rn.rows.length)} / ${rn.rows.length}`);
    const out = await ai({
      system: "You clean YouTube music video titles and descriptions. Remove every artist / performer name and feature credit (e.g. 'M Huncho – ', 'Drake Ft M Huncho - ', 'ft. Don Toliver', '(feat. X)', 'X x Y – '), keeping only the song name plus any version tag such as (Music Video), (Remix), Part 2, #Shorts. Never add artist names, never invent words. If a title has no artist name, return it unchanged. For each description, remove every artist / performer name, feature credit and artist hashtag (also names of artists credited in any of the titles), and change nothing else: keep every other line, link, emoji and word exactly as written. Return exactly one title and one description per input video, in the same order.",
      content: [{ type: "text", text: JSON.stringify({ artistsOnThisChannel: [...new Set(rn.rows.flatMap((r) => artistsIn(r.old)))], videos: batch.map((r) => ({ title: r.old, description: r.oldDesc })) }) }],
      schema: { type: "object", properties: { titles: arr(str), descriptions: arr(str) }, required: ["titles", "descriptions"], additionalProperties: false },
      effort: "low",
    });
    if (!Array.isArray(out.titles) || out.titles.length !== batch.length || !Array.isArray(out.descriptions) || out.descriptions.length !== batch.length)
      throw new Error("AI returned the wrong number of titles. The free cleaner's results are kept.");
    all.titles.push(...out.titles); all.descriptions.push(...out.descriptions);
    }
    rn.rows.forEach((r, i) => {
      const t = String(all.titles[i] || "").replace(/[<>]/g, "").trim().slice(0, 100);
      if (t) r.title = t;
      r.desc = String(all.descriptions[i] ?? r.desc).replace(/[<>]/g, "");
      r.tick = true;
    });
    status("rnStatus", "AI titles ready ✓ Check them below.", "ok");
    rnRender();
  } catch (e) { status("rnStatus", e.message, "err"); }
  finally { btn.disabled = false; }
};

$("rnGoBtn").onclick = async () => {
  const todo = rn.rows.filter((r) => r.tick && r.title.trim() && (r.title !== r.old || r.desc !== r.oldDesc));
  if (!todo.length) return alert("Nothing ticked to rename.");
  if (!hasEditScope()) { if (confirm("Sign in again and allow “manage your YouTube videos”?")) signIn(true); return; }
  const brand = $("rnBrand").checked ? channelName() : null;
  if (!confirm(`Rename ${todo.length} video${todo.length > 1 ? "s" : ""} on ${channelName() || "your channel"}? Titles and descriptions change as shown; tags and everything else stay the same.`)) return;
  const btn = $("rnGoBtn"); btn.disabled = true;
  let ok = 0;
  const fails = [];
  try {
    for (const [i, r] of todo.entries()) {
      let title = r.title.replace(/[<>]/g, "").trim();
      if (brand && title !== r.old && !splitBrand(title)[1]) title = `${title.slice(0, 97 - brand.length)} - ${brand}`;
      title = title.slice(0, 100);
      status("rnStatus", `Renaming ${i + 1} of ${todo.length}: ${title}`);
      try {
        await getToken(2);
        // Snippet updates replace the whole snippet, so everything else is sent back unchanged.
        const sn = r.snippet;
        const snippet = { title, description: r.desc.replace(/[<>]/g, "").slice(0, 4900), categoryId: sn.categoryId, ...(sn.tags ? { tags: sn.tags } : {}), ...(sn.defaultLanguage ? { defaultLanguage: sn.defaultLanguage } : {}) };
        const res = await gapi("https://www.googleapis.com/youtube/v3/videos?part=snippet", {
          method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: r.id, snippet }),
        });
        r.old = r.title = res?.snippet?.title || title; r.oldDesc = r.desc = res?.snippet?.description ?? snippet.description; r.snippet = res?.snippet || { ...sn, ...snippet };
        ok++;
      } catch (e) {
        fails.push(`${r.old}: ${e.message}`);
        if (/quota/i.test(e.message)) { fails.push("YouTube's daily limit reached. Tap Rename again tomorrow for the rest."); break; }
        if (/sign in/i.test(e.message)) break;
      }
    }
  } finally { btn.disabled = false; }
  rnRender();
  status("rnStatus", `Renamed ${ok} of ${todo.length} ✓${fails.length ? `\nNot renamed:\n${fails.join("\n")}` : ""}`, fails.length ? "err" : "ok");
};

$("chLoadBtn").onclick = async () => {
  const btn = $("chLoadBtn"); btn.disabled = true; btn.textContent = "Loading…";
  try {
    const c = (await gapi("https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics,contentDetails&mine=true")).items?.[0];
    if (!c) throw new Error("No YouTube channel on this Google account.");
    const s = c.statistics;
    let a28 = null;
    try {
      const end = new Date(), start = new Date(Date.now() - 28 * 864e5);
      const r = await gapi(`https://youtubeanalytics.googleapis.com/v2/reports?ids=channel==MINE&startDate=${ymd(start)}&endDate=${ymd(end)}&metrics=views,estimatedMinutesWatched,averageViewDuration,subscribersGained,subscribersLost`);
      a28 = r.rows?.[0];
    } catch (e) { console.warn("analytics", e); }
    const uploads = c.contentDetails.relatedPlaylists.uploads;
    const pl = await gapi(`https://www.googleapis.com/youtube/v3/playlistItems?part=contentDetails&maxResults=25&playlistId=${uploads}`);
    const ids = (pl.items || []).map((i) => i.contentDetails.videoId).join(",");
    const vids = ids ? (await gapi(`https://www.googleapis.com/youtube/v3/videos?part=snippet,statistics,contentDetails&id=${ids}`)).items : [];

    let html = `<p><b>${esc(c.snippet.title)}</b></p><div class="stats">
      <div class="stat"><b>${s.hiddenSubscriberCount ? "hidden" : num(s.subscriberCount)}</b><span>subscribers</span></div>
      <div class="stat"><b>${num(s.viewCount)}</b><span>total views</span></div>
      <div class="stat"><b>${num(s.videoCount)}</b><span>videos</span></div>`;
    if (a28) html += `
      <div class="stat"><b>${num(a28[0])}</b><span>views, last 28 days</span></div>
      <div class="stat"><b>${num(Math.round(a28[1] / 60))} h</b><span>watch time, last 28 days</span></div>
      <div class="stat"><b>${fmtTime(a28[2])}</b><span>avg view duration</span></div>
      <div class="stat"><b>+${num(a28[3] - a28[4])}</b><span>net subs, last 28 days</span></div>`;
    html += "</div>";
    $("chSummary").innerHTML = html;

    const rows = vids.map((v) => {
      const days = Math.max(1, (Date.now() - new Date(v.snippet.publishedAt)) / 864e5);
      const views = +v.statistics.viewCount || 0;
      return { title: v.snippet.title, views, perDay: views / days, likes: +v.statistics.likeCount || 0, comments: +v.statistics.commentCount || 0, dur: isoDur(v.contentDetails.duration), date: v.snippet.publishedAt.slice(0, 10) };
    });
    const avg = rows.reduce((a, r) => a + r.perDay, 0) / (rows.length || 1);
    $("chVideos").innerHTML = `<table><tr><th>Video</th><th class="n">Views</th><th class="n">/day</th><th class="n">Likes</th></tr>${rows.map((r) =>
      `<tr><td>${r.perDay > avg * 1.5 ? "🔥 " : ""}${esc(r.title)}<br><small style="color:var(--muted)">${r.date} · ${r.dur <= 180 ? "Short" : fmtTime(r.dur)}</small></td><td class="n">${num(r.views)}</td><td class="n">${r.perDay.toFixed(1)}</td><td class="n">${num(r.likes)}</td></tr>`).join("")}</table><p class="hint">🔥 = 1.5× your average views per day. Make more like these.</p>`;
    $("chVideosCard").hidden = false;

    ch.summary = [
      `Channel: ${c.snippet.title}. Subscribers: ${s.subscriberCount}. Total views: ${s.viewCount}. Videos: ${s.videoCount}.`,
      a28 && `Last 28 days: ${a28[0]} views, ${Math.round(a28[1] / 60)} watch hours, avg view duration ${a28[2]}s, +${a28[3]} / -${a28[4]} subs.`,
      "Recent uploads (title | date | length s | views | views/day | likes | comments):",
      ...rows.map((r) => `${r.title} | ${r.date} | ${r.dur} | ${r.views} | ${r.perDay.toFixed(1)} | ${r.likes} | ${r.comments}`),
    ].filter(Boolean).join("\n");
  } catch (e) { $("chSummary").innerHTML = `<p class="status err">${esc(e.message)}</p>`; }
  finally { btn.disabled = false; btn.textContent = "Refresh stats"; }
};

$("chPlanBtn").onclick = async () => {
  if (!ch.summary) return alert("Load your stats first.");
  const btn = $("chPlanBtn"); btn.disabled = true; btn.textContent = "Thinking…";
  try {
    const text = await ai({
      system: "You are a YouTube growth strategist. Base every point on the numbers given. Be specific to this channel, not generic.",
      content: `${ch.summary}\n\n${channelContext()}\n\nWrite a 30-day growth plan to grow subscribers, views and watch time:\n## What's working (from the data)\n## What's holding the channel back\n## Next 6 video ideas (title + why it fits the data)\n## Shorts plan\n## Upload schedule\n## This week's 3 actions`,
      maxTokens: 8000,
    });
    $("chPlan").innerHTML = md(text);
  } catch (e) { $("chPlan").innerHTML = `<p class="status err">${esc(e.message)}</p>`; }
  finally { btn.disabled = false; btn.textContent = "✨ AI growth plan"; }
};
$("chCouncilBtn").onclick = () => {
  $("coQuestion").value = "Looking at my channel's numbers, what's the single biggest thing stopping it from growing, and what should I do about it in the next 30 days?";
  $("coUseStats").checked = true;
  showTab("council");
};

const CHECKLIST = [
  "Hook in the first 5 seconds: show the payoff or the problem, no long intro",
  "Title ≤ 65 characters, promises one clear thing",
  "Thumbnail: one face or object, 3–4 words max, readable at phone size",
  "Title and thumbnail say different things that work together",
  "Cut every pause and 'um' — re-hook viewers every 30–60 seconds",
  "Ask for the subscribe after you've delivered value, not at the start",
  "End screen pointing to your next best video (keeps session watch time)",
  "Chapters in the description for videos over 3 minutes",
  "Reply to comments in the first hour after posting",
  "Post 2–3 Shorts per long video, each pointing to the full video",
  "Upload on a schedule you can keep for 3 months",
  "Check which videos get 🔥 in the Channel tab and make more like them",
];
function renderChecklist() {
  const done = JSON.parse(localStorage.getItem("tp.check") || "[]");
  $("checklist").className = "checklist";
  $("checklist").innerHTML = CHECKLIST.map((c, i) => `<label class="check"><input type="checkbox" data-i="${i}" ${done.includes(i) ? "checked" : ""}> ${esc(c)}</label>`).join("");
  $("checklist").querySelectorAll("input").forEach((x) => (x.onchange = () => {
    const d = [...$("checklist").querySelectorAll("input:checked")].map((y) => +y.dataset.i);
    localStorage.setItem("tp.check", JSON.stringify(d));
  }));
}

/* ---------------- boot ---------------- */
loadSettingsForm();
renderChecklist();
$("auCategory").innerHTML = $("upCategory").innerHTML;
const justSignedIn = handleOAuthRedirect();
renderAuth();
refreshQueueBanner();
if (!settings.clientId) {
  $("welcome").hidden = false;
  $("wOrigin").textContent = location.origin;
  $("wRedirect").textContent = redirectUri();
  showTab("settings");
}
else if (justSignedIn) { showTab(localStorage.getItem("tp.returnTab") || "auto"); loadMyChannel(); }
else if (auth && minutesLeft() >= 1) loadMyChannel();
if ("serviceWorker" in navigator && location.protocol === "https:") navigator.serviceWorker.register("sw.js").catch(() => {});
