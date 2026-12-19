'use strict';
/*
 * Video Downloader All-Format — pemakaian pribadi, terkunci password.
 * Backend: Express + yt-dlp + ffmpeg (spawn dengan argumen array, tanpa shell).
 */
const express = require('express');
const { spawn } = require('child_process');
const crypto = require('crypto');
const dns = require('dns').promises;
const fs = require('fs');
const fsp = require('fs/promises');
const net = require('net');
const path = require('path');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const PASSWORD_HASH = process.env.APP_PASSWORD_HASH || '';
// Bila SESSION_SECRET belum dipasang, pakai secret sementara per-instance
// supaya aplikasi tidak crash (sesi login reset saat instance berganti).
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const SECRET_IS_EPHEMERAL = !process.env.SESSION_SECRET;
// Hash harus format scrypt:<saltHex>:<hashHex>; selain itu dianggap belum setup.
const HASH_VALID = /^scrypt:[0-9a-fA-F]+:[0-9a-fA-F]+$/.test(PASSWORD_HASH);
const CONFIGURED = HASH_VALID;
const YTDLP = process.env.YTDLP_PATH || (fs.existsSync(path.join(__dirname,'bin','yt-dlp')) ? path.join(__dirname,'bin','yt-dlp') : 'yt-dlp');
const IS_VERCEL = !!process.env.VERCEL;
const DOWNLOAD_DIR = path.resolve(process.env.DOWNLOAD_DIR || (IS_VERCEL ? '/tmp/downloads' : path.join(__dirname, 'downloads')));
const FILE_TTL_MS = Number(process.env.FILE_TTL_HOURS || 6) * 3600 * 1000;
const MAX_DURATION = Number(process.env.MAX_DURATION_SECONDS || 4 * 3600);
const MAX_FILESIZE = process.env.MAX_FILESIZE || (IS_VERCEL ? '200M' : '4G');
const SESSION_TTL_MS = 12 * 3600 * 1000;

if (!CONFIGURED) {
  // JANGAN crash: tampilkan halaman setup. Download tetap terkunci.
  console.error('APP_PASSWORD_HASH belum diatur/valid; mode setup aktif.');
}
try { fs.mkdirSync(DOWNLOAD_DIR, { recursive: true }); }
catch (e) { console.error('Folder download tidak bisa dibuat:', e.message); }

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', process.env.TRUST_PROXY === '1' || IS_VERCEL);
app.use(express.json({ limit: '32kb' }));

const SETUP_HTML = `<!doctype html>
<html lang="id"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Setup — Downloader All-Format</title>
<link rel="stylesheet" href="style.css"></head>
<body><main class="card">
<h1>🎬 Downloader All-Format</h1>
<p class="sub">Website sudah jalan, tinggal satu langkah setup.</p>
<h2>Password belum dipasang</h2>
<p>Environment variable <code>APP_PASSWORD_HASH</code> belum diatur (atau formatnya
belum benar), jadi halaman download masih terkunci demi keamanan.</p>
<ol>
<li>Buka dashboard Vercel → project <b>website-download-all-format</b> →
<b>Settings → Environment Variables</b>.</li>
<li>Tambahkan <code>APP_PASSWORD_HASH</code> dengan nilai hash password
(format <code>scrypt:…:…</code>) untuk <b>Production</b>.</li>
<li>Tambahkan juga <code>SESSION_SECRET</code> dengan string acak panjang
untuk <b>Production</b> (tanpa ini sesi login reset berkala).</li>
<li><b>Deployments → Redeploy</b> deployment terakhir, lalu muat ulang halaman ini.</li>
</ol>
<p class="sub">Nilai hash dan secret yang sudah disiapkan tersimpan di VPS
(<code>/root/video-downloader-vercel-credentials.txt</code>), ambil lewat Termius.
Jangan kirim isinya lewat chat.</p>
</main></body></html>`;

app.use((req, res, next) => {
  if (CONFIGURED) return next();
  if (req.path.startsWith('/api/')) {
    return res.status(503).json({
      error: 'Setup belum selesai: APP_PASSWORD_HASH belum dipasang di Environment Variables Vercel. Pasang APP_PASSWORD_HASH dan SESSION_SECRET, lalu Redeploy.',
      setup: true,
    });
  }
  if (req.path === '/' || req.path === '/index.html') {
    return res.status(200).type('html').send(SETUP_HTML);
  }
  return next();
});
app.use(express.static(path.join(__dirname, 'public'), { index: 'index.html' }));

/* ---------- password & session ---------- */
function verifyPassword(password) {
  // Format: scrypt:<saltHex>:<hashHex>  (dibuat oleh scripts/hash-password.js)
  const parts = PASSWORD_HASH.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  try {
    const salt = Buffer.from(parts[1], 'hex');
    const expected = Buffer.from(parts[2], 'hex');
    const actual = crypto.scryptSync(String(password), salt, expected.length);
    return crypto.timingSafeEqual(actual, expected);
  } catch { return false; }
}
function makeSession() {
  const payload = Buffer.from(JSON.stringify({ exp: Date.now() + SESSION_TTL_MS })).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}
function validSession(token) {
  if (!token || !token.includes('.')) return false;
  const [payload, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  const a = Buffer.from(sig); const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  try { return JSON.parse(Buffer.from(payload, 'base64url').toString()).exp > Date.now(); }
  catch { return false; }
}
function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function requireAuth(req, res, next) {
  if (!validSession(parseCookies(req).session)) return res.status(401).json({ error: 'Belum login.' });
  next();
}

/* ---------- rate limit sederhana per IP ---------- */
const buckets = new Map();
function rateLimit(max, windowMs) {
  return (req, res, next) => {
    const key = `${req.ip}:${req.path}`;
    const now = Date.now();
    const arr = (buckets.get(key) || []).filter((t) => now - t < windowMs);
    if (arr.length >= max) return res.status(429).json({ error: 'Terlalu banyak permintaan, tunggu sebentar.' });
    arr.push(now); buckets.set(key, arr); next();
  };
}

/* ---------- validasi URL anti-SSRF ---------- */
function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) || // link-local + metadata cloud
      (a === 100 && b >= 64 && b <= 127);
  }
  const low = ip.toLowerCase();
  return low === '::1' || low.startsWith('fe80:') || low.startsWith('fc') || low.startsWith('fd') ||
    low.startsWith('::ffff:127.') || low.startsWith('::ffff:10.') || low.startsWith('::ffff:192.168.');
}
async function validateUrl(raw) {
  let u;
  try { u = new URL(String(raw || '')); } catch { throw new Error('URL tidak valid.'); }
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('Hanya URL http/https yang diizinkan.');
  const host = u.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('Alamat lokal tidak diizinkan.');
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error('Alamat IP privat tidak diizinkan.');
  } else {
    const records = await dns.lookup(host, { all: true }).catch(() => []);
    if (!records.length) throw new Error('Domain tidak bisa di-resolve.');
    if (records.some((r) => isPrivateIp(r.address))) throw new Error('Domain mengarah ke alamat privat.');
  }
  return u.toString();
}

/* ---------- yt-dlp helpers (tanpa shell) ---------- */
function runYtdlp(args, { timeoutMs = 120000, onLine } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(YTDLP, args, { shell: false, windowsHide: true });
    let stdout = ''; let stderr = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('Proses timeout.')); }, timeoutMs);
    child.stdout.on('data', (d) => {
      const text = d.toString();
      stdout += text;
      if (onLine) text.split(/[\r\n]+/).forEach((line) => line && onLine(line));
    });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (e) => { clearTimeout(timer); reject(new Error(`yt-dlp tidak bisa dijalankan: ${e.message}`)); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Error((stderr || stdout || `yt-dlp keluar dengan kode ${code}`).trim().slice(-600)));
    });
  });
}
const BASE_ARGS = ['--no-playlist', '--no-warnings', '--no-progress', '--restrict-filenames'];
let FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
try { if (!process.env.FFMPEG_PATH) FFMPEG = require('ffmpeg-static') || FFMPEG; } catch {}
const IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'avif', 'heic', 'heif', 'tif', 'tiff', 'svg']);
const AUDIO_EXTS = new Set(['mp3', 'm4a', 'opus', 'ogg', 'oga', 'wav', 'flac', 'aac', 'wma', 'aiff', 'alac']);
const VIDEO_EXTS = new Set(['mp4', 'webm', 'mkv', 'mov', 'avi', 'flv', '3gp', 'ts', 'm4v', 'wmv', 'mpg', 'mpeg', 'ogv']);
const CONVERT_VIDEO = new Set(['mp4', 'mkv', 'webm', 'mov', 'avi']);
const CONVERT_AUDIO = new Set(['mp3', 'm4a', 'opus', 'ogg', 'wav', 'flac', 'aac']);
const CONVERT_IMAGE = new Set(['jpg', 'png', 'webp', 'gif', 'bmp', 'avif']);
function extOfUrl(u) {
  try { return (new URL(u).pathname.split('.').pop() || '').toLowerCase().replace(/[^a-z0-9]/g, ''); }
  catch { return ''; }
}
function classifyFormat(f) {
  const ext = String(f.ext || '').toLowerCase();
  if (IMAGE_EXTS.has(ext) || (f.vcodec === 'none' && f.acodec === 'none')) return 'photo';
  if (f.vcodec === 'none' || (AUDIO_EXTS.has(ext) && !f.height)) return 'audio';
  return 'video';
}
function runFfmpeg(args, timeoutMs = 60 * 60 * 1000) {
  return new Promise((resolve, reject) => {
    const child = spawn(FFMPEG, args, { shell: false, windowsHide: true });
    let stderr = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('Konversi timeout.')); }, timeoutMs);
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (e) => { clearTimeout(timer); reject(new Error(`ffmpeg tidak bisa dijalankan: ${e.message}`)); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error((stderr || `ffmpeg keluar dengan kode ${code}`).trim().slice(-600)));
    });
  });
}
async function convertFile(file, targetExt) {
  const dir = path.dirname(file);
  const base = path.basename(file, path.extname(file));
  const out = path.join(dir, `${base}.${targetExt}`);
  if (path.resolve(out) === path.resolve(file)) return file;
  const args = ['-y', '-i', file];
  if (CONVERT_IMAGE.has(targetExt)) {
    if (targetExt === 'jpg') args.push('-q:v', '2');
  } else if (CONVERT_AUDIO.has(targetExt)) {
    args.push('-vn');
    if (targetExt === 'mp3') args.push('-codec:a', 'libmp3lame', '-q:a', '0');
    else if (targetExt === 'm4a' || targetExt === 'aac') args.push('-codec:a', 'aac', '-b:a', '256k');
    else if (targetExt === 'opus') args.push('-codec:a', 'libopus', '-b:a', '192k');
    else if (targetExt === 'ogg') args.push('-codec:a', 'libvorbis', '-q:a', '6');
    else if (targetExt === 'flac') args.push('-codec:a', 'flac');
    else if (targetExt === 'wav') args.push('-codec:a', 'pcm_s16le');
  } else if (CONVERT_VIDEO.has(targetExt)) {
    // Coba salin stream dulu (cepat, tanpa turun kualitas); bila kontainer
    // menolak codec-nya, encode ulang H.264/AAC yang kompatibel luas.
    try {
      await runFfmpeg([...args, '-codec', 'copy', out]);
      await fsp.rm(file, { force: true });
      return out;
    } catch { /* lanjut encode ulang di bawah */ }
    args.push('-codec:v', 'libx264', '-preset', 'medium', '-crf', '18',
      '-codec:a', 'aac', '-b:a', '192k');
    if (targetExt === 'webm') {
      args.splice(args.indexOf('-codec:v'), 6, '-codec:v', 'libvpx-vp9', '-b:v', '0', '-crf', '30',
        '-codec:a', 'libopus', '-b:a', '160k');
    }
  }
  args.push(out);
  await runFfmpeg(args);
  await fsp.rm(file, { force: true });
  return out;
}

/* ---------- API ---------- */
app.post('/api/login', rateLimit(10, 15 * 60 * 1000), (req, res) => {
  if (!verifyPassword(req.body && req.body.password)) {
    return res.status(401).json({ error: 'Password salah.' });
  }
  const secure = req.secure ? '; Secure' : '';
  res.setHeader('Set-Cookie',
    `session=${encodeURIComponent(makeSession())}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_MS / 1000}${secure}`);
  res.json({ ok: true });
});
app.post('/api/logout', (req, res) => {
  res.setHeader('Set-Cookie', 'session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
  res.json({ ok: true });
});
app.get('/api/me', requireAuth, (req, res) => res.json({ ok: true }));

app.post('/api/info', requireAuth, rateLimit(30, 60 * 1000), async (req, res) => {
  try {
    const url = await validateUrl(req.body && req.body.url);
    const out = await runYtdlp([...BASE_ARGS, '--dump-single-json', '--skip-download', url]);
    const info = JSON.parse(out);
    if (info.duration && info.duration > MAX_DURATION) {
      return res.status(400).json({ error: `Durasi melebihi batas ${Math.round(MAX_DURATION / 3600)} jam.` });
    }
    // Kumpulkan dari entri utama + entries (postingan foto/carousel).
    const sources = [info, ...(Array.isArray(info.entries) ? info.entries.filter(Boolean) : [])];
    const formats = [];
    const seenFormat = new Set();
    for (const src of sources) {
      for (const f of src.formats || []) {
        if (!f.format_id) continue;
        const key = `${src.id || ''}:${f.format_id}`;
        if (seenFormat.has(key)) continue;
        seenFormat.add(key);
        const group = classifyFormat(f);
        formats.push({
          formatId: String(f.format_id),
          ext: String(f.ext || '').toLowerCase(),
          height: f.height || null,
          width: f.width || null,
          fps: f.fps || null,
          vcodec: f.vcodec || 'none',
          acodec: f.acodec || 'none',
          filesize: f.filesize || f.filesize_approx || null,
          note: f.format_note || '',
          group, // video | audio | photo
          kind: group === 'photo' ? 'photo'
            : group === 'audio' ? 'audio'
            : (f.acodec === 'none' ? 'video-only' : 'video+audio'),
        });
      }
    }
    formats.sort((a, b) => ((b.width || 0) * (b.height || 0)) - ((a.width || 0) * (a.height || 0))
      || (b.filesize || 0) - (a.filesize || 0));
    // Foto/thumbnail: semua ukuran yang disediakan sumber, terbesar dulu.
    const photos = [];
    const seenPhoto = new Set();
    for (const src of sources) {
      const thumbs = [...(src.thumbnails || [])];
      if (src.thumbnail) thumbs.push({ url: src.thumbnail });
      for (const t of thumbs) {
        if (!t || !t.url || seenPhoto.has(t.url)) continue;
        seenPhoto.add(t.url);
        photos.push({
          id: String(t.id || photos.length),
          ext: extOfUrl(t.url) || 'jpg',
          width: t.width || null,
          height: t.height || null,
          filesize: null,
        });
      }
    }
    photos.sort((a, b) => ((b.width || 0) * (b.height || 0)) - ((a.width || 0) * (a.height || 0)));
    res.json({
      title: info.title || '(tanpa judul)',
      thumbnail: info.thumbnail || (sources.find((s) => s.thumbnail) || {}).thumbnail || null,
      duration: info.duration || null,
      uploader: info.uploader || info.channel || null,
      extractor: info.extractor_key || info.extractor || null,
      formats,
      photos,
    });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

/* ---------- job download ---------- */
const jobs = new Map();
function safeJobDir(id) {
  const dir = path.resolve(DOWNLOAD_DIR, id);
  if (!dir.startsWith(DOWNLOAD_DIR + path.sep)) throw new Error('Path tidak valid.');
  return dir;
}
app.post('/api/download', requireAuth, rateLimit(20, 60 * 1000), async (req, res) => {
  try {
    const url = await validateUrl(req.body && req.body.url);
    // mode: best | mp4 | webm | mkv | audio | photo | format
    const mode = String((req.body && req.body.mode) || 'best');
    const formatId = String((req.body && req.body.formatId) || '');
    const kind = String((req.body && req.body.kind) || '');
    const convertTo = String((req.body && req.body.convertTo) || '').toLowerCase();
    if (convertTo && !CONVERT_VIDEO.has(convertTo) && !CONVERT_AUDIO.has(convertTo)
      && !CONVERT_IMAGE.has(convertTo)) throw new Error('Format konversi tidak didukung.');
    let selector = null; let extra = []; let photoOnly = false;
    if (mode === 'audio') {
      selector = 'bestaudio/best';
      extra = ['--extract-audio', '--audio-format', 'mp3', '--audio-quality', '0'];
    } else if (mode === 'photo') {
      photoOnly = true; // thumbnail/foto terbesar dari sumber
    } else if (mode === 'format') {
      if (!/^[A-Za-z0-9._+\-]+$/.test(formatId)) throw new Error('Format tidak valid.');
      if (kind === 'video-only') {
        // Gabung dengan audio terbaik; MKV menampung semua codec apa adanya.
        selector = `${formatId}+bestaudio/${formatId}`;
        extra = ['--merge-output-format', 'mkv'];
      } else {
        selector = formatId; // format persis seperti dari sumber (video/audio/foto)
      }
    } else if (['mp4', 'webm', 'mkv'].includes(mode)) {
      selector = mode === 'mp4'
        ? 'bestvideo[ext=mp4]+bestaudio[ext=m4a]/bestvideo*+bestaudio/best'
        : mode === 'webm'
          ? 'bestvideo[ext=webm]+bestaudio[ext=webm]/bestvideo*+bestaudio/best'
          : 'bestvideo*+bestaudio/best';
      extra = ['--merge-output-format', mode, '--remux-video', mode];
    } else { // best: kualitas tertinggi, kontainer MKV agar codec tidak diubah
      selector = 'bestvideo*+bestaudio/best';
      extra = ['--merge-output-format', 'mkv'];
    }
    const id = crypto.randomBytes(12).toString('hex');
    const dir = safeJobDir(id);
    await fsp.mkdir(dir, { recursive: true });
    const job = { id, status: 'running', progress: 0, file: null, filename: null, error: null, createdAt: Date.now() };
    jobs.set(id, job);
    const outTemplate = path.join(dir, '%(title).80B [%(id)s].%(ext)s');
    const args = photoOnly
      ? ['--no-playlist', '--no-warnings', '--newline', '--restrict-filenames',
        '--skip-download', '--write-thumbnail',
        '-o', outTemplate, url]
      : ['--no-playlist', '--no-warnings', '--newline', '--restrict-filenames',
        '--max-filesize', MAX_FILESIZE,
        '--match-filter', `duration < ${MAX_DURATION}`,
        '-f', selector, ...extra,
        '-o', outTemplate,
        '--print', 'after_move:filepath',
        url];
    const jobPromise = runYtdlp(args, {
      timeoutMs: IS_VERCEL ? 55000 : 60 * 60 * 1000,
      onLine: (line) => {
        const m = line.match(/\[download\]\s+([\d.]+)%/);
        if (m) job.progress = Math.min(100, Number(m[1]));
        const trimmed = line.trim();
        if (trimmed.startsWith(dir + path.sep)) job.file = trimmed;
      },
    }).then(async () => {
      if (!job.file || !fs.existsSync(job.file)) {
        const files = (await fsp.readdir(dir)).filter((f) => !f.endsWith('.part'));
        if (!files.length) throw new Error('File hasil tidak ditemukan.');
        // Bila lebih dari satu file, ambil yang terbesar.
        const sized = await Promise.all(files.map(async (f) => ({
          f, size: (await fsp.stat(path.join(dir, f))).size,
        })));
        sized.sort((a, b) => b.size - a.size);
        job.file = path.join(dir, sized[0].f);
      }
      if (convertTo) {
        job.progress = Math.max(job.progress, 95);
        job.file = await convertFile(job.file, convertTo);
      }
      job.filename = path.basename(job.file);
      job.progress = 100; job.status = 'done';
    }).catch((e) => { job.status = 'error'; job.error = e.message; });
    if (IS_VERCEL) await jobPromise; // serverless: selesaikan dalam satu request
    res.json({ jobId: id, status: job.status, error: job.error });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.get('/api/jobs/:id', requireAuth, (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job tidak ditemukan.' });
  res.json({ status: job.status, progress: job.progress, filename: job.filename, error: job.error });
});
app.get('/api/jobs/:id/file', requireAuth, (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || job.status !== 'done' || !job.file) return res.status(404).json({ error: 'File belum siap.' });
  const file = path.resolve(job.file);
  if (!file.startsWith(DOWNLOAD_DIR + path.sep) || !fs.existsSync(file)) {
    return res.status(404).json({ error: 'File tidak ditemukan.' });
  }
  res.download(file, job.filename);
});

app.get('/api/health', (req, res) => res.json({
  ok: true, configured: CONFIGURED, ephemeralSecret: SECRET_IS_EPHEMERAL,
}));

/* ---------- error rapi, jangan sampai FUNCTION_INVOCATION_FAILED ---------- */
app.use('/api', (req, res) => res.status(404).json({ error: 'Endpoint tidak ditemukan.' }));
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error('Error:', err && err.message);
  if (res.headersSent) return;
  const status = err && err.type === 'entity.parse.failed' ? 400 : 500;
  res.status(status).json({
    error: status === 400 ? 'Body JSON tidak valid.' : 'Terjadi kesalahan di server. Coba lagi sebentar.',
  });
});

/* ---------- hapus file lama otomatis ---------- */
async function cleanup() {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if (now - job.createdAt > FILE_TTL_MS) jobs.delete(id);
  }
  try {
    for (const name of await fsp.readdir(DOWNLOAD_DIR)) {
      const p = path.join(DOWNLOAD_DIR, name);
      const st = await fsp.stat(p).catch(() => null);
      if (st && now - st.mtimeMs > FILE_TTL_MS) await fsp.rm(p, { recursive: true, force: true });
    }
  } catch { /* abaikan */ }
}
setInterval(cleanup, 30 * 60 * 1000).unref();
cleanup();

if (!IS_VERCEL) app.listen(PORT, HOST, () => console.log(`Video downloader jalan di http://${HOST}:${PORT}`));
module.exports = app;
