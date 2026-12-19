# Video Downloader All-Format

Website pengunduh video **untuk pemakaian pribadi**, terkunci password.
Tempel link, ambil info (judul, thumbnail, durasi, daftar format), pilih
kualitas termasuk yang tertinggi atau audio saja MP3, lalu download dengan
progress bar. Backend memakai [yt-dlp](https://github.com/yt-dlp/yt-dlp) +
ffmpeg, jadi mendukung semua situs yang didukung yt-dlp: YouTube, TikTok,
Instagram, Facebook, X, dan ratusan situs lain, sampai kualitas tertinggi
yang tersedia di sumbernya. Video ber-DRM (mis. Netflix) tidak bisa diunduh.

File hasil download dihapus otomatis setelah 6 jam (bisa diubah).

## Keamanan

- Login password tunggal; yang disimpan hanya hash scrypt di `.env`.
- Session cookie `HttpOnly` + `SameSite=Lax`, ditandatangani HMAC.
- Rate limit login dan API.
- Validasi URL anti-SSRF: hanya http/https, alamat privat/localhost/metadata
  cloud diblokir.
- yt-dlp dijalankan dengan argumen array (tanpa shell), input user tidak
  pernah dieksekusi sebagai perintah.
- Batas durasi dan ukuran file (lihat `.env.example`).

Jangan buka website ini untuk publik. Pakai password yang kuat, dan bila
memakai domain, pasang HTTPS (mis. reverse proxy Caddy/Nginx + Let's Encrypt)
lalu set `TRUST_PROXY=1` di `.env`.

## Deploy di VPS (Docker, cara termudah)

Prasyarat: Docker + Docker Compose terpasang di VPS Ubuntu.

```bash
git clone <URL-REPO-INI>
cd video-downloader-all-format
cp .env.example .env
```

Buat hash password dan secret, lalu isi ke `.env`:

```bash
node scripts/hash-password.js "password-pilihanmu"
# atau tanpa Node di host:
docker run --rm node:22-bookworm-slim node -e "const c=require('crypto');const s=c.randomBytes(16);console.log('scrypt:'+s.toString('hex')+':'+c.scryptSync(process.argv[1],s,64).toString('hex'))" "password-pilihanmu"
openssl rand -hex 32   # untuk SESSION_SECRET
nano .env
```

Jalankan:

```bash
docker compose up -d --build
docker compose logs -f
```

Buka di browser: `http://IP-VPS-KAMU:3000` lalu login dengan password tadi.
Pastikan port 3000 diizinkan firewall VPS bila ingin diakses dari luar;
lebih aman lagi hanya lewat SSH tunnel:
`ssh -L 3000:127.0.0.1:3000 user@IP-VPS-KAMU` lalu buka `http://localhost:3000`.

## Update yt-dlp

yt-dlp sering perlu diperbarui mengikuti perubahan situs sumber:

```bash
docker compose build --no-cache
docker compose up -d
```

## Jalan tanpa Docker (pengembangan lokal)

Prasyarat: Node.js 20+, `yt-dlp` dan `ffmpeg` ada di PATH.

```bash
npm install
cp .env.example .env   # isi APP_PASSWORD_HASH dan SESSION_SECRET
set -a; source .env; set +a
npm start
```

Buka `http://localhost:3000`.

## Konfigurasi (.env)

| Variabel | Default | Keterangan |
| --- | --- | --- |
| `APP_PASSWORD_HASH` | wajib | Hash scrypt dari `scripts/hash-password.js` |
| `SESSION_SECRET` | wajib | String acak panjang untuk tanda tangan session |
| `PORT` | `3000` | Port server |
| `FILE_TTL_HOURS` | `6` | Umur file hasil sebelum dihapus otomatis |
| `MAX_DURATION_SECONDS` | `14400` | Batas durasi video (detik) |
| `MAX_FILESIZE` | `4G` | Batas ukuran file hasil |
| `TRUST_PROXY` | kosong | Isi `1` bila di belakang reverse proxy HTTPS |

## Struktur

- `server.js` — backend Express + API + job download + cleanup otomatis
- `public/` — frontend terang (HTML/CSS/JS, tanpa framework)
- `scripts/hash-password.js` — membuat hash password
- `Dockerfile`, `docker-compose.yml` — deploy di VPS
