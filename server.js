// page部署版13音乐源1.1.1 MoorHost 版：静态页面 + 13音源适配层 + 同域代理
// 和 Cloudflare 版 _worker.js 同一套逻辑，换成 Node 服务器跑在 MoorHost。
// 环境变量：PORT（MoorHost 填 8080）、BACKEND_URL（后端地址，可选）、PASSWORD（服务器口令，可选）
"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = process.env.PORT || 8080;
const BACKEND_DEFAULT = "https://go-music-dl--go-music-dl.apps.moorhost.com";
const SOURCES13 = ["netease","qq","kugou","kuwo","migu","qianqian","soda","apple","spotify","fivesing","jamendo","joox","bilibili"];
const QUALITY_MAP = { "128": "standard", "192": "higher", "320": "high", "999": "lossless" };
const ALLOW_SUFFIX = ["music.126.net","126.net","bilivideo.com","bilivideo.cn","joox.com","kuwo.cn",
  "qq.com","gtimg.cn","kugou.com","migu.cn","mzstatic.com","scdn.co","apps.moorhost.com"];
const AUDIO_EXT = /\.(mp3|flac|m4a|aac|ogg|oga|wav|opus|ape)(\?|$)/i;
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".png": "image/png", ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8" };

function backendBase() {
  return (process.env.BACKEND_URL || BACKEND_DEFAULT).replace(/\/+$/, "");
}
function sendJson(res, obj, status = 200, extra = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...extra });
  res.end(body);
}
function decodeEntities(t) {
  return String(t || "")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}
function parseSongCards(html, fallbackSource) {
  const out = [];
  const re = /<li class="song-card"([\s\S]*?)>/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    const attrs = {};
    const are = /data-([a-z-]+)=(?:"([^"]*)"|'([^']*)')/g;
    let a;
    while ((a = are.exec(m[1])) !== null) attrs[a[1]] = decodeEntities(a[2] !== undefined ? a[2] : a[3]);
    if (!attrs.id || !attrs.name) continue;
    out.push({
      id: attrs.id, name: attrs.name, artist: attrs.artist || "",
      album: attrs.album || "", source: attrs.source || fallbackSource,
      cover: (attrs.cover || "").replace(/^http:/, "https:"),
      pic_id: "", url_id: attrs.id, lyric_id: attrs.id,
      duration: attrs.duration || "", extra: attrs.extra || "",
    });
  }
  return out;
}
async function backendFetch(pathname, timeoutMs, extraHeaders) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs || 60000);
  try {
    return await fetch(backendBase() + pathname, {
      signal: ctl.signal,
      headers: { "User-Agent": "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36",
        ...(extraHeaders || {}) },
    });
  } finally { clearTimeout(t); }
}
async function backendSearch(sources, q, page, count) {
  const list = (Array.isArray(sources) ? sources : [sources]).filter(x => SOURCES13.includes(x));
  const pathname = "/music/search?q=" + encodeURIComponent(q) + "&type=song" +
    list.map(x => "&sources=" + encodeURIComponent(x)).join("") +
    "&page=" + page + "&page_size=" + count;
  const r = await backendFetch(pathname, 90000);
  if (!r.ok) throw new Error("backend search " + r.status);
  return parseSongCards(await r.text(), list[0] || "netease");
}
/* 拿直链：先 inspect 验证直链；拿不到再试后端 stream 中转（Apple 等 inspect 失败但 stream 能播）；
   还不行就照 go-music-dl 的 switch_source 逻辑，自动换到能播的源找同一首歌。 */
async function inspectSong(id, source, extra, duration, quality) {
  let pathname = "/music/inspect?id=" + encodeURIComponent(id) + "&source=" +
    encodeURIComponent(source) + "&quality=" + quality;
  if (extra) pathname += "&extra=" + encodeURIComponent(extra);
  if (duration) pathname += "&duration=" + encodeURIComponent(duration);
  let j = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await backendFetch(pathname, 60000);
    j = await r.json().catch(() => null);
    if (j && (j.valid || !j.retryable)) break;
    await new Promise(r2 => setTimeout(r2, Math.min(3000, (j && j.retry_after_ms) || 1500)));
  }
  return j;
}
function streamPath(id, source, extra, duration, name, artist) {
  let pathname = "/music/download?id=" + encodeURIComponent(id) + "&source=" +
    encodeURIComponent(source) + "&stream=1";
  if (name) pathname += "&name=" + encodeURIComponent(name);
  if (artist) pathname += "&artist=" + encodeURIComponent(artist);
  if (extra) pathname += "&extra=" + encodeURIComponent(extra);
  if (duration) pathname += "&duration=" + encodeURIComponent(duration);
  return pathname;
}
async function streamCheck(id, source, extra, duration, name, artist) {
  try {
    const r = await backendFetch(streamPath(id, source, extra, duration, name, artist),
      60000, { Range: "bytes=0-1" });
    const ct = (r.headers.get("content-type") || "").toLowerCase();
    let size = 0;
    const cr = r.headers.get("content-range") || "";
    const m = cr.match(/\/(\d+)$/);
    if (m) size = parseInt(m[1], 10);
    else size = parseInt(r.headers.get("content-length") || "0", 10) || 0;
    const ok = (r.status === 200 || r.status === 206) &&
      (ct.startsWith("audio/") || ct.includes("octet-stream"));
    if (r.body) { try { await r.body.cancel(); } catch {} }
    return ok ? size : 0;
  } catch { return 0; }
}
function sameOriginStreamUrl(id, source, extra, duration, name, artist, br) {
  let u = "/api/music?types=stream&id=" + encodeURIComponent(id) + "&source=" +
    encodeURIComponent(source) + "&br=" + encodeURIComponent(br || "320");
  if (name) u += "&name=" + encodeURIComponent(name);
  if (artist) u += "&artist=" + encodeURIComponent(artist);
  if (extra) u += "&extra=" + encodeURIComponent(extra);
  if (duration) u += "&duration=" + encodeURIComponent(duration);
  return u;
}
const SWITCH_TARGETS = ["netease", "bilibili", "joox", "fivesing", "apple"];
async function resolvePlayable(id, source, extra, duration, quality, br, name, artist) {
  const j = await inspectSong(id, source, extra, duration, quality);
  if (j && j.valid && j.url && !j.preview_only) {
    return { url: String(j.url).replace(/^http:/, "https:"), size: parseSizeBytes(j.size),
      bitrate: j.bitrate || "", preview_only: false, source };
  }
  if (j && j.preview_only) return { url: "", size: parseSizeBytes(j.size), preview_only: true, source };
  if (source !== "spotify" && source !== "soda") {
    const size = await streamCheck(id, source, extra, duration, name, artist);
    if (size > 200 * 1024) {
      return { url: sameOriginStreamUrl(id, source, extra, duration, name, artist, br),
        size, bitrate: "", preview_only: false, source };
    }
  }
  if (name) {
    for (const target of SWITCH_TARGETS) {
      if (target === source) continue;
      try {
        const pathname = "/music/switch_source?name=" + encodeURIComponent(name) +
          "&artist=" + encodeURIComponent(artist || "") + "&source=" + encodeURIComponent(source) +
          "&target=" + target + "&duration=" + encodeURIComponent(duration || "") + "&auto=1";
        const r = await backendFetch(pathname, 30000);
        let sw = r.ok ? await r.json().catch(() => null) : null;
        if (!sw || !sw.id) {
          /* switch_source 没匹配上时，直接去目标源搜同名歌取第一首 */
          const found = await backendSearch([target], name + " " + (artist || ""), 1, 5).catch(() => []);
          const hit = found.find(x => x.name === name) || found[0];
          if (!hit) continue;
          sw = { id: hit.id, extra: hit.extra, duration: hit.duration };
        }
        const swExtra = typeof sw.extra === "string" ? sw.extra : JSON.stringify(sw.extra || {});
        const sub = await resolvePlayableBasic(sw.id, target, swExtra,
          String(sw.duration || duration || ""), quality, br, name, artist);
        if (sub && sub.url) return { ...sub, switched_from: source };
      } catch {}
    }
  }
  return { url: "", size: 0, preview_only: source === "spotify" || source === "soda", source };
}
async function resolvePlayableBasic(id, source, extra, duration, quality, br, name, artist) {
  const j = await inspectSong(id, source, extra, duration, quality);
  if (j && j.valid && j.url && !j.preview_only) {
    return { url: String(j.url).replace(/^http:/, "https:"), size: parseSizeBytes(j.size),
      bitrate: j.bitrate || "", preview_only: false, source };
  }
  if (j && j.preview_only) return null;
  const size = await streamCheck(id, source, extra, duration, name, artist);
  if (size > 200 * 1024) {
    return { url: sameOriginStreamUrl(id, source, extra, duration, name, artist, br),
      size, bitrate: "", preview_only: false, source };
  }
  return null;
}
function parseSizeBytes(sizeStr) {
  const m = String(sizeStr || "").match(/([\d.]+)\s*(KB|MB|GB|B)/i);
  if (!m) return 0;
  const mul = { B: 1, KB: 1024, MB: 1048576, GB: 1073741824 }[m[2].toUpperCase()] || 1;
  return Math.round(parseFloat(m[1]) * mul);
}

/* 服务器口令（可选，环境变量 PASSWORD） */
function authToken(password) {
  return crypto.createHash("sha256").update("solara:" + password).digest("hex");
}
function isLoggedIn(req) {
  if (!process.env.PASSWORD) return true;
  const m = (req.headers.cookie || "").match(/(?:^|;\s*)auth=([^;]+)/);
  return !!m && m[1] === authToken(process.env.PASSWORD);
}
function readBody(req) {
  return new Promise(resolve => {
    let data = "";
    req.on("data", c => { data += c; if (data.length > 1e6) req.destroy(); });
    req.on("end", () => { try { resolve(JSON.parse(data || "{}")); } catch { resolve({}); } });
    req.on("error", () => resolve({}));
  });
}

async function handleMusic(url, req, res) {
  const type = url.searchParams.get("types") || "";
  const source = (url.searchParams.get("source") || "netease").toLowerCase();
  try {
    if (type === "search") {
      const list = source.split(",").map(x => x.trim()).filter(x => SOURCES13.includes(x));
      if (!list.length) return sendJson(res, []);
      const q = url.searchParams.get("name") || "";
      const page = Math.max(1, parseInt(url.searchParams.get("pages") || "1", 10) || 1);
      const count = Math.min(50, Math.max(1, parseInt(url.searchParams.get("count") || "20", 10) || 20));
      const songs = await backendSearch(list, q, page, count);
      return sendJson(res, songs, 200, { "Cache-Control": "public, s-maxage=300" });
    }
    if (type === "stream") {
      const id = url.searchParams.get("id") || "";
      const pathname = streamPath(id, source, url.searchParams.get("extra") || "",
        url.searchParams.get("duration") || "", url.searchParams.get("name") || "",
        url.searchParams.get("artist") || "");
      const headers = {};
      if (req.headers.range) headers.Range = req.headers.range;
      if (req.headers["if-range"]) headers["If-Range"] = req.headers["if-range"];
      const r = await backendFetch(pathname, 120000, headers);
      const h = { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" };
      for (const k of ["content-type", "content-length", "content-range", "etag", "last-modified"]) {
        const v = r.headers.get(k);
        if (v) h[k] = v;
      }
      if (r.status === 206 || (r.headers.get("accept-ranges") || "").includes("bytes"))
        h["accept-ranges"] = "bytes";
      res.writeHead(r.status, h);
      if (req.method === "HEAD" || !r.body) return res.end();
      const reader = r.body.getReader();
      (async () => {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!res.write(Buffer.from(value))) await new Promise(r2 => res.once("drain", r2));
          }
        } catch {}
        res.end();
      })();
      return;
    }
    if (type === "url") {
      const id = url.searchParams.get("id") || "";
      const br = url.searchParams.get("br") || "128";
      const quality = QUALITY_MAP[br] || "standard";
      const out = await resolvePlayable(id, source, url.searchParams.get("extra") || "",
        url.searchParams.get("duration") || "", quality, br,
        url.searchParams.get("name") || "", url.searchParams.get("artist") || "");
      return sendJson(res, out, 200, { "Cache-Control": "no-store" });
    }
    if (type === "lyric") {
      const id = url.searchParams.get("id") || "";
      let pathname = "/music/lyric?id=" + encodeURIComponent(id) + "&source=" + encodeURIComponent(source);
      const extra = url.searchParams.get("extra") || "";
      if (extra) pathname += "&extra=" + encodeURIComponent(extra);
      const r = await backendFetch(pathname, 60000);
      let text = r.ok ? await r.text() : "";
      if (text.includes("纯音乐 / 无歌词")) text = "";
      return sendJson(res, { lyric: text }, 200, { "Cache-Control": "public, s-maxage=3600" });
    }
    if (type === "pic") return sendJson(res, { url: "" });
    if (type === "playlist") {
      const chartKw = { "3778678": "抖音热歌", "19723756": "热门流行", "3779629": "新歌", "60198": "Billboard" };
      const kw = chartKw[url.searchParams.get("id") || ""] || "热门";
      const songs = await backendSearch("netease", kw, 1, 20);
      return sendJson(res, { playlist: { tracks: songs.map(s => ({
        id: s.id, name: s.name, source: s.source, extra: s.extra, duration: s.duration,
        ar: [{ name: s.artist }], al: { name: s.album, picUrl: s.cover },
      })) } });
    }
    return sendJson(res, { error: "unknown types" }, 400);
  } catch (e) {
    return sendJson(res, { error: "后端暂时连不上（可能在睡觉唤醒），稍等再试",
      detail: String((e && e.message) || e) }, 502);
  }
}

async function handleProxy(url, req, res) {
  if (url.searchParams.get("ping") === "1") return sendJson(res, { ok: true, proxy: true });
  let target;
  try { target = new URL(url.searchParams.get("u") || ""); }
  catch { res.writeHead(400); return res.end("bad url"); }
  if (target.protocol !== "https:" && target.protocol !== "http:") {
    res.writeHead(400); return res.end("bad protocol");
  }
  const host = target.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".local") || /^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    res.writeHead(403); return res.end("not allowed");
  }
  const allowedHost = ALLOW_SUFFIX.some(s => host === s || host.endsWith("." + s));
  const looksAudio = AUDIO_EXT.test(target.pathname);
  const looksImage = /\.(jpe?g|png|webp|gif)(\?|$)/i.test(target.pathname);
  if (!allowedHost && !looksAudio && !looksImage) {
    res.writeHead(403); return res.end("not allowed");
  }
  const fwd = { "User-Agent": "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36" };
  if (host.endsWith("kuwo.cn")) fwd["Referer"] = "https://www.kuwo.cn/";
  else if (host.endsWith("bilivideo.com") || host.endsWith("bilivideo.cn")) fwd["Referer"] = "https://www.bilibili.com/";
  else if (host.endsWith("126.net")) fwd["Referer"] = "https://music.163.com/";
  else if (host.endsWith("joox.com")) fwd["Referer"] = "https://www.joox.com/";
  else if (host.endsWith("qq.com") || host.endsWith("gtimg.cn")) fwd["Referer"] = "https://y.qq.com/";
  else if (host.endsWith("kugou.com")) fwd["Referer"] = "https://www.kugou.com/";
  else if (host.endsWith("migu.cn")) fwd["Referer"] = "https://music.migu.cn/";
  if (req.headers.range) fwd["Range"] = req.headers.range;
  if (req.headers["if-range"]) fwd["If-Range"] = req.headers["if-range"];
  let r;
  try { r = await fetch(target.toString(), { method: req.method, headers: fwd, redirect: "follow" }); }
  catch { res.writeHead(502); return res.end("upstream error"); }
  if (!allowedHost) {
    const ct = (r.headers.get("content-type") || "").toLowerCase();
    if (!ct.startsWith("audio/") && !ct.startsWith("image/") && !ct.includes("octet-stream")) {
      res.writeHead(403); return res.end("not allowed");
    }
  }
  const h = { "Access-Control-Allow-Origin": "*" };
  for (const k of ["content-type", "content-length", "content-range", "etag", "last-modified", "cache-control"]) {
    const v = r.headers.get(k);
    if (v) h[k] = v;
  }
  if (r.status === 206 || (r.headers.get("accept-ranges") || "").includes("bytes"))
    h["accept-ranges"] = "bytes";
  const extType = { flac: "audio/flac", mp3: "audio/mpeg", m4a: "audio/mp4", aac: "audio/aac",
    ogg: "audio/ogg", oga: "audio/ogg", wav: "audio/wav", opus: "audio/opus", ape: "audio/x-ape" };
  const extM = target.pathname.match(/\.(flac|mp3|m4a|aac|ogg|oga|wav|opus|ape)$/i);
  if (extM) h["content-type"] = extType[extM[1].toLowerCase()];
  if (url.searchParams.get("dl") === "1") {
    let name = (url.searchParams.get("name") || "music.mp3")
      .replace(/[\\/:*?"<>| -]/g, "_").slice(0, 150) || "music.mp3";
    const ascii = name.replace(/[^\x20-\x7e]/g, "_");
    h["content-disposition"] = 'attachment; filename="' + ascii + '"; filename*=UTF-8\'\'' + encodeURIComponent(name);
  }
  res.writeHead(r.status, h);
  if (req.method === "HEAD" || !r.body) return res.end();
  const reader = r.body.getReader();
  (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!res.write(Buffer.from(value))) await new Promise(r2 => res.once("drain", r2));
      }
    } catch {}
    res.end();
  })();
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://local");
  const pathname = url.pathname;
  try {
    if (pathname.endsWith("/api/auth")) {
      const serverAuth = !!process.env.PASSWORD;
      return sendJson(res, { serverAuth, loggedIn: serverAuth ? isLoggedIn(req) : true, d1: false });
    }
    if (pathname.endsWith("/api/login")) {
      if (req.method !== "POST") return sendJson(res, { success: false }, 405);
      if (!process.env.PASSWORD) return sendJson(res, { success: true });
      const body = await readBody(req);
      if (body.password !== process.env.PASSWORD) return sendJson(res, { success: false }, 401);
      const parts = ["auth=" + authToken(process.env.PASSWORD), "Max-Age=" + 48 * 3600,
        "Path=/", "SameSite=Lax", "HttpOnly"];
      if ((req.headers["x-forwarded-proto"] || "").includes("https")) parts.push("Secure");
      return sendJson(res, { success: true }, 200, { "Set-Cookie": parts.join("; ") });
    }
    if (pathname.endsWith("/api/logout")) {
      return sendJson(res, { success: true }, 200,
        { "Set-Cookie": "auth=; Max-Age=0; Path=/; SameSite=Lax; HttpOnly" });
    }
    if (pathname.endsWith("/api/storage")) {
      return sendJson(res, { d1Available: false, data: {} }); // MoorHost 版收藏存浏览器本地
    }
    if (pathname.endsWith("/api/music") || pathname.endsWith("/proxy")) {
      if (!isLoggedIn(req)) return sendJson(res, { error: "Unauthorized", message: "Login required" }, 401);
      return pathname.endsWith("/api/music") ? handleMusic(url, req, res) : handleProxy(url, req, res);
    }
    // 静态文件
    let file = pathname === "/" ? "/index.html" : pathname;
    file = path.normalize(file).replace(/^(\.\.[/\\])+/, "");
    const full = path.join(__dirname, file);
    if (!full.startsWith(__dirname) || /server\.js$|Dockerfile$/.test(full)) { res.writeHead(403); return res.end(); }
    fs.readFile(full, (err, data) => {
      if (err) { res.writeHead(404); return res.end("not found"); }
      res.writeHead(200, { "Content-Type": MIME[path.extname(full)] || "application/octet-stream",
        "Cache-Control": file.endsWith("index.html") ? "no-cache" : "public, max-age=86400" });
      res.end(req.method === "HEAD" ? undefined : data);
    });
  } catch (e) {
    if (!res.headersSent) sendJson(res, { error: String((e && e.message) || e) }, 500);
  }
});
server.listen(PORT, "0.0.0.0", () => console.log("page13-music listening on " + PORT));
