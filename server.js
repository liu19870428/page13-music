// page部署版13音乐源1.0.0 MoorHost 版：静态页面 + 13音源适配层 + 同域代理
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
async function backendFetch(pathname, timeoutMs) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs || 60000);
  try {
    return await fetch(backendBase() + pathname, {
      signal: ctl.signal,
      headers: { "User-Agent": "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36" },
    });
  } finally { clearTimeout(t); }
}
async function backendSearch(source, q, page, count) {
  const pathname = "/music/search?q=" + encodeURIComponent(q) + "&type=song&sources=" +
    encodeURIComponent(source) + "&page=" + page + "&page_size=" + count;
  const r = await backendFetch(pathname, 90000);
  if (!r.ok) throw new Error("backend search " + r.status);
  return parseSongCards(await r.text(), source);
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

async function handleMusic(url, res) {
  const type = url.searchParams.get("types") || "";
  const source = (url.searchParams.get("source") || "netease").toLowerCase();
  try {
    if (type === "search") {
      if (!SOURCES13.includes(source)) return sendJson(res, []);
      const q = url.searchParams.get("name") || "";
      const page = Math.max(1, parseInt(url.searchParams.get("pages") || "1", 10) || 1);
      const count = Math.min(50, Math.max(1, parseInt(url.searchParams.get("count") || "20", 10) || 20));
      const songs = await backendSearch(source, q, page, count);
      return sendJson(res, songs, 200, { "Cache-Control": "public, s-maxage=300" });
    }
    if (type === "url") {
      const id = url.searchParams.get("id") || "";
      const quality = QUALITY_MAP[url.searchParams.get("br") || "128"] || "standard";
      let pathname = "/music/inspect?id=" + encodeURIComponent(id) + "&source=" +
        encodeURIComponent(source) + "&quality=" + quality;
      const extra = url.searchParams.get("extra") || "";
      const duration = url.searchParams.get("duration") || "";
      if (extra) pathname += "&extra=" + encodeURIComponent(extra);
      if (duration) pathname += "&duration=" + encodeURIComponent(duration);
      let j = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        const r = await backendFetch(pathname, 90000);
        j = await r.json().catch(() => null);
        if (j && (j.valid || !j.retryable)) break;
        await new Promise(r2 => setTimeout(r2, Math.min(3000, (j && j.retry_after_ms) || 1500)));
      }
      if (!j || !j.valid || !j.url) return sendJson(res, { url: "", size: 0, preview_only: !!(j && j.preview_only) });
      if (j.preview_only) return sendJson(res, { url: "", size: parseSizeBytes(j.size), preview_only: true });
      return sendJson(res, { url: String(j.url).replace(/^http:/, "https:"),
        size: parseSizeBytes(j.size), bitrate: j.bitrate || "", preview_only: false },
        200, { "Cache-Control": "no-store" });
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
      return pathname.endsWith("/api/music") ? handleMusic(url, res) : handleProxy(url, req, res);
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
