// Unduh binary yt-dlp resmi saat build (Vercel tidak menyediakan yt-dlp).
const fs = require('fs'); const path = require('path'); const https = require('https');
const dest = path.join(__dirname, '..', 'bin', 'yt-dlp');
fs.mkdirSync(path.dirname(dest), { recursive: true });
function get(url, redirects = 0) {
  https.get(url, { headers: { 'User-Agent': 'video-downloader-build' } }, (res) => {
    if ([301,302,303,307,308].includes(res.statusCode) && res.headers.location && redirects < 5) {
      res.resume(); return get(res.headers.location, redirects + 1);
    }
    if (res.statusCode !== 200) { console.error('yt-dlp download HTTP', res.statusCode); process.exit(1); }
    const out = fs.createWriteStream(dest);
    res.pipe(out);
    out.on('finish', () => { fs.chmodSync(dest, 0o755); console.log('yt-dlp tersimpan di', dest); });
  }).on('error', (e) => { console.error(e); process.exit(1); });
}
get('https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux');
