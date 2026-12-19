'use strict';
const $ = (id) => document.getElementById(id);
let currentUrl = '';

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
  return data;
}
function fmtDuration(s) {
  if (!s) return '';
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), d = Math.floor(s % 60);
  return h ? `${h}j ${m}m ${d}d` : `${m}m ${d}d`;
}
function fmtSize(b) {
  if (!b) return '';
  return ` • ${(b / 1048576).toFixed(1)} MB`;
}
function showApp() { $('loginBox').hidden = true; $('appBox').hidden = false; }

$('loginBtn').onclick = async () => {
  $('loginError').textContent = '';
  try {
    await api('/api/login', { method: 'POST', body: JSON.stringify({ password: $('password').value }) });
    showApp();
  } catch (e) { $('loginError').textContent = e.message; }
};
$('password').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('loginBtn').click(); });
$('logoutBtn').onclick = async () => { await api('/api/logout', { method: 'POST' }); location.reload(); };

$('infoBtn').onclick = async () => {
  $('error').textContent = ''; $('infoBox').hidden = true; $('progressBox').hidden = true;
  $('infoBtn').disabled = true; $('infoBtn').textContent = 'Mengambil…';
  try {
    currentUrl = $('url').value.trim();
    const info = await api('/api/info', { method: 'POST', body: JSON.stringify({ url: currentUrl }) });
    $('title').textContent = info.title;
    $('meta').textContent = [info.uploader, fmtDuration(info.duration), info.extractor].filter(Boolean).join(' • ');
    if (info.thumbnail) { $('thumb').src = info.thumbnail; $('thumb').hidden = false; }
    else $('thumb').hidden = true;
    const sel = $('format');
    sel.innerHTML = '';
    const quick = document.createElement('optgroup');
    quick.label = '⚡ Pilihan cepat';
    quick.append(
      new Option('⭐ Video kualitas tertinggi (MKV, codec asli)', JSON.stringify({ mode: 'best' })),
      new Option('🎬 Video MP4 kualitas tertinggi', JSON.stringify({ mode: 'mp4' })),
      new Option('🎬 Video WebM kualitas tertinggi', JSON.stringify({ mode: 'webm' })),
      new Option('🎬 Video MKV kualitas tertinggi', JSON.stringify({ mode: 'mkv' })),
      new Option('🎵 Audio saja (MP3)', JSON.stringify({ mode: 'audio' })),
      new Option('🖼️ Foto / thumbnail terbesar', JSON.stringify({ mode: 'photo' })),
    );
    sel.append(quick);
    const groups = { video: '🎬 Video — semua format', audio: '🎵 Audio — semua format', photo: '🖼️ Foto — semua format' };
    for (const [group, label] of Object.entries(groups)) {
      const items = (info.formats || []).filter((f) => f.group === group);
      if (group === 'photo') {
        for (const p of info.photos || []) {
          items.push({
            formatId: '', ext: p.ext, width: p.width, height: p.height,
            filesize: p.filesize, note: 'thumbnail/foto', kind: 'photo', group: 'photo',
          });
        }
      }
      if (!items.length) continue;
      const og = document.createElement('optgroup');
      og.label = label;
      for (const f of items) {
        const res = f.width && f.height ? `${f.width}×${f.height}` : (f.height ? `${f.height}p` : '');
        const text = [res, f.ext.toUpperCase(), f.kind,
          f.fps ? `${f.fps}fps` : '', fmtSize(f.filesize).replace(' • ', ''), f.note]
          .filter(Boolean).join(' • ');
        const value = f.formatId
          ? JSON.stringify({ mode: 'format', formatId: f.formatId, kind: f.kind })
          : JSON.stringify({ mode: 'photo' });
        og.append(new Option(text, value));
      }
      sel.append(og);
    }
    $('infoBox').hidden = false;
  } catch (e) { $('error').textContent = e.message; }
  $('infoBtn').disabled = false; $('infoBtn').textContent = 'Ambil Info';
};

$('downloadBtn').onclick = async () => {
  $('error').textContent = ''; $('fileLink').hidden = true;
  $('progressBox').hidden = false; $('barFill').style.width = '0%';
  $('progressText').textContent = 'Menyiapkan download…';
  $('downloadBtn').disabled = true;
  try {
    const choice = JSON.parse($('format').value);
    if ($('convert').value) choice.convertTo = $('convert').value;
    const { jobId } = await api('/api/download', {
      method: 'POST', body: JSON.stringify({ url: currentUrl, ...choice }),
    });
    const timer = setInterval(async () => {
      try {
        const job = await api(`/api/jobs/${jobId}`);
        $('barFill').style.width = `${job.progress || 0}%`;
        $('progressText').textContent = job.status === 'done'
          ? `Selesai: ${job.filename}` : `Mengunduh… ${Math.round(job.progress || 0)}%`;
        if (job.status === 'done') {
          clearInterval(timer);
          const link = $('fileLink');
          link.href = `/api/jobs/${jobId}/file`;
          link.hidden = false;
          $('downloadBtn').disabled = false;
        } else if (job.status === 'error') {
          clearInterval(timer);
          $('error').textContent = job.error || 'Download gagal.';
          $('downloadBtn').disabled = false;
        }
      } catch (e) {
        clearInterval(timer); $('error').textContent = e.message; $('downloadBtn').disabled = false;
      }
    }, 1000);
  } catch (e) {
    $('error').textContent = e.message; $('downloadBtn').disabled = false;
  }
};

api('/api/me').then(showApp).catch(() => {});
