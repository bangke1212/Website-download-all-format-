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
const SESSION_SECRET = process.env.SESSION_SECRET || '';
const YTDLP = process.env.YTDLP_PATH || 'yt-dlp';
const DOWNLOAD_DIR = path.resolve(process.env.DOWNLOAD_DIR || path.join(__dirname, 'downloads'));
const FILE_TTL_MS = Number(process.env.FILE_TTL_HOURS || 6) * 3600 * 1000;
const MAX_DURATION = Number(process.env.MAX_DURATION_SECONDS || 4 * 3600);
const MAX_FILESIZE = process.env.MAX_FILESIZE || '4G';
const SESSION_TTL_MS = 12 * 3600 * 1000;

if (!PASSWORD_HASH || !SESSION_SECRET) {
  console.error('APP_PASSWORD_HASH dan SESSION_SECRET wajib diisi. Lihat README.md / .env.example');
  process.exit(1);
}
fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', process.env.TRUST_PROXY === '1');
app.use(express.json({ limit: '32kb' }));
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
    const formats = (info.formats || [])
      .filter((f) => f.format_id && (f.vcodec !== 'none' || f.acodec !== 'none'))
      .map((f) => ({
        formatId: String(f.format_id),
        ext: f.ext || '',
        height: f.height || null,
        width: f.width || null,
        fps: f.fps || null,
        vcodec: f.vcodec || 'none',
        acodec: f.acodec || 'none',
        filesize: f.filesize || f.filesize_approx || null,
        note: f.format_note || '',
        kind: f.vcodec === 'none' ? 'audio' : (f.acodec === 'none' ? 'video-only' : 'video+audio'),
      }))
      .sort((a, b) => (b.height || 0) - (a.height || 0));
    res.json({
      title: info.title || '(tanpa judul)',
      thumbnail: info.thumbnail || null,
      duration: info.duration || null,
      uploader: info.uploader || info.channel || null,
      extractor: info.extractor_key || info.extractor || null,
      formats,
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
    const mode = String((req.body && req.body.mode) || 'best'); // best | audio | format
    const formatId = String((req.body && req.body.formatId) || '');
    const kind = String((req.body && req.body.kind) || '');
    let selector; let extra = [];
    if (mode === 'audio') {
      selector = 'bestaudio/best';
      extra = ['--extract-audio', '--audio-format', 'mp3', '--audio-quality', '0'];
    } else if (mode === 'format') {
      if (!/^[A-Za-z0-9._+\-]+$/.test(formatId)) throw new Error('Format tidak valid.');
      selector = kind === 'video-only' ? `${formatId}+bestaudio/${formatId}` : formatId;
      extra = ['--merge-output-format', 'mp4'];
    } else {
      selector = 'bestvideo*+bestaudio/best';
      extra = ['--merge-output-format', 'mp4'];
    }
    const id = crypto.randomBytes(12).toString('hex');
    const dir = safeJobDir(id);
    await fsp.mkdir(dir, { recursive: true });
    const job = { id, status: 'running', progress: 0, file: null, filename: null, error: null, createdAt: Date.now() };
    jobs.set(id, job);
    const args = [
      '--no-playlist', '--no-warnings', '--newline', '--restrict-filenames',
      '--max-filesize', MAX_FILESIZE,
      '--match-filter', `duration < ${MAX_DURATION}`,
      '-f', selector, ...extra,
      '-o', path.join(dir, '%(title).80B [%(id)s].%(ext)s'),
      '--print', 'after_move:filepath',
      url,
    ];
    runYtdlp(args, {
      timeoutMs: 60 * 60 * 1000,
      onLine: (line) => {
        const m = line.match(/\[download\]\s+([\d.]+)%/);
        if (m) job.progress = Math.min(100, Number(m[1]));
        const trimmed = line.trim();
        if (trimmed.startsWith(dir + path.sep)) job.file = trimmed;
      },
    }).then(async () => {
      if (!job.file || !fs.existsSync(job.file)) {
        const files = (await fsp.readdir(dir)).filter((f) => !f.endsWith('.part'));
        if (files.length) job.file = path.join(dir, files[0]);
      }
      if (!job.file) throw new Error('File hasil tidak ditemukan.');
      job.filename = path.basename(job.file);
      job.progress = 100; job.status = 'done';
    }).catch((e) => { job.status = 'error'; job.error = e.message; });
    res.json({ jobId: id });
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

app.listen(PORT, HOST, () => console.log(`Video downloader jalan di http://${HOST}:${PORT}`));
