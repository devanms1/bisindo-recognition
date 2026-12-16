/**
 * panduan.js — Halaman Panduan Gerakan BISINDO
 *
 * Fitur:
 *  - Muat manifest 40 kelas dari /api/video-manifest
 *  - Tampilkan daftar kosakata + pencarian
 *  - Player video MP4 via endpoint /api/video/{class}/{file}
 *  - Navigasi prev/next antar video contoh
 *  - Kontrol kecepatan 0.5x / 0.75x / 1x + loop
 *  - Tombol "Buka Kamera" → kembali ke beranda
 *
 * Versi publik: tidak ada pencatatan status/progres pengujian.
 */

'use strict';

// ─── State ──────────────────────────────────────────────────────────────────
let manifest       = {};   // { kelas: [file1, file2, ...] }
let classes        = [];   // array nama kelas berurutan
let currentClass   = null;
let currentIdx     = 0;    // index video dalam kelas saat ini

// ─── DOM refs ────────────────────────────────────────────────────────────────
const kataList         = document.getElementById('kataList');
const searchInput      = document.getElementById('searchKata');
const emptyState       = document.getElementById('emptyState');
const playerSection    = document.getElementById('playerSection');
const playerKata       = document.getElementById('playerKata');
const playerFileInfo   = document.getElementById('playerFileInfo');
const playerCountInfo  = document.getElementById('playerCountInfo');
const videoPlayer      = document.getElementById('videoPlayer');
const videoSrc         = document.getElementById('videoSrc');
const videoLoading     = document.getElementById('videoLoading');
const btnPrevVid       = document.getElementById('btnPrevVid');
const btnNextVid       = document.getElementById('btnNextVid');
const btnPlayPause     = document.getElementById('btnPlayPause');
const loopCheck        = document.getElementById('loopCheck');
const thumbList        = document.getElementById('thumbList');
const testKataLabel    = document.getElementById('testKataLabel');
const btnUjiGerakan    = document.getElementById('btnUjiGerakan');
const psTotal          = document.getElementById('psTotal');

// ─── Init ────────────────────────────────────────────────────────────────────
(async function init() {
  await fetchManifest();
  buildKataList();
})();

// ─── Manifest ────────────────────────────────────────────────────────────────
async function fetchManifest() {
  try {
    const res = await fetch('/api/video-manifest');
    if (!res.ok) throw new Error('Gagal memuat manifest');
    manifest = await res.json();
    classes  = Object.keys(manifest).sort();
  } catch (e) {
    console.error('[Panduan] Manifest error:', e);
    kataList.innerHTML = '<li style="padding:1rem;color:#f87171">Gagal memuat daftar video. Pastikan server berjalan.</li>';
  }
}

// ─── Daftar kosakata ─────────────────────────────────────────────────────────
function buildKataList() {
  kataList.innerHTML = '';
  psTotal.textContent = classes.length;

  classes.forEach(cls => {
    const li = document.createElement('li');
    li.className = 'kata-item';
    li.dataset.class = cls;

    const count = manifest[cls] ? manifest[cls].length : 0;
    li.innerHTML = `
      <span class="kata-name">${cls}</span>
      <span class="kata-count">${count}</span>
    `;
    li.addEventListener('click', () => selectClass(cls));
    kataList.appendChild(li);
  });
}

// ─── Pencarian ───────────────────────────────────────────────────────────────
searchInput.addEventListener('input', () => {
  const q = searchInput.value.trim().toLowerCase();
  kataList.querySelectorAll('.kata-item').forEach(li => {
    const name = li.dataset.class.toLowerCase();
    li.classList.toggle('hidden', q.length > 0 && !name.includes(q));
  });
});

// ─── Pilih kosakata ──────────────────────────────────────────────────────────
function selectClass(cls) {
  if (!manifest[cls]) return;

  // Hapus active state lama
  kataList.querySelectorAll('.kata-item').forEach(li => li.classList.remove('active'));
  const li = kataList.querySelector(`[data-class="${CSS.escape(cls)}"]`);
  if (li) {
    li.classList.add('active');
    li.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  currentClass = cls;
  currentIdx   = 0;

  // Tampilkan panel player
  emptyState.classList.add('hidden');
  playerSection.classList.remove('hidden');

  // Update header
  playerKata.textContent    = cls;
  testKataLabel.textContent = cls;

  // Bangun thumbnail
  buildThumbs();

  // Muat video pertama
  loadVideo(0);
}

// ─── Thumbnail ───────────────────────────────────────────────────────────────
function buildThumbs() {
  thumbList.innerHTML = '';
  const files = manifest[currentClass] || [];
  files.forEach((_, i) => {
    const btn = document.createElement('button');
    btn.className = i === 0 ? 'thumb-btn active' : 'thumb-btn';
    btn.textContent = String(i + 1).padStart(2, '0');
    btn.title = `Contoh ${i + 1}`;
    btn.addEventListener('click', () => loadVideo(i));
    thumbList.appendChild(btn);
  });
}

function setActiveThumb(idx) {
  thumbList.querySelectorAll('.thumb-btn').forEach((btn, i) => {
    btn.classList.toggle('active', i === idx);
  });
  // Scroll thumbnail ke posisi aktif
  const activeBtn = thumbList.querySelectorAll('.thumb-btn')[idx];
  if (activeBtn) activeBtn.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
}

// ─── Muat video ──────────────────────────────────────────────────────────────
function loadVideo(idx) {
  const files = manifest[currentClass] || [];
  if (idx < 0 || idx >= files.length) return;

  currentIdx = idx;
  const filename = files[idx];
  const encodedClass = encodeURIComponent(currentClass);
  const encodedFile  = encodeURIComponent(filename);
  const url = `/api/video/${encodedClass}/${encodedFile}`;

  // Tampilkan loading
  videoLoading.classList.remove('hidden');
  videoPlayer.pause();

  // Update src
  videoSrc.src = url;
  videoPlayer.load();

  // Update info
  playerFileInfo.textContent  = filename;
  playerCountInfo.textContent = `Contoh ${idx + 1} dari ${files.length}`;

  // Update navigasi
  btnPrevVid.disabled = idx === 0;
  btnNextVid.disabled = idx === files.length - 1;

  // Update thumbnail
  setActiveThumb(idx);

  // Tombol putar kembali ke kondisi awal
  updatePlayButton();
}

videoPlayer.addEventListener('canplay', () => {
  videoLoading.classList.add('hidden');
});

// ─── Tombol putar / jeda ─────────────────────────────────────────────────────
function updatePlayButton() {
  btnPlayPause.textContent = videoPlayer.paused ? '▶ Putar' : '⏸ Jeda';
}

btnPlayPause.addEventListener('click', () => {
  if (videoPlayer.paused) videoPlayer.play();
  else videoPlayer.pause();
});

videoPlayer.addEventListener('play',  updatePlayButton);
videoPlayer.addEventListener('pause', updatePlayButton);
videoPlayer.addEventListener('ended', updatePlayButton);
updatePlayButton();
videoPlayer.addEventListener('error', () => {
  videoLoading.classList.add('hidden');
  console.warn('[Panduan] Error memuat video:', videoSrc.src);
});
videoPlayer.addEventListener('ended', () => {
  if (loopCheck.checked) {
    videoPlayer.currentTime = 0;
    videoPlayer.play();
  }
});

// ─── Navigasi prev/next ──────────────────────────────────────────────────────
btnPrevVid.addEventListener('click', () => {
  if (currentClass) loadVideo(currentIdx - 1);
});
btnNextVid.addEventListener('click', () => {
  if (currentClass) loadVideo(currentIdx + 1);
});

// ─── Kecepatan ───────────────────────────────────────────────────────────────
document.querySelectorAll('.speed-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    const speed = parseFloat(btn.dataset.speed);
    videoPlayer.playbackRate = speed;
    document.querySelectorAll('.speed-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
  });
});

// ─── Loop ────────────────────────────────────────────────────────────────────
loopCheck.addEventListener('change', () => {
  videoPlayer.loop = loopCheck.checked;
});

// ─── Uji Gerakan Ini ─────────────────────────────────────────────────────────
btnUjiGerakan.addEventListener('click', () => {
  window.location.href = '/';
});

// ─── Keyboard navigasi ────────────────────────────────────────────────────────
document.addEventListener('keydown', e => {
  if (document.activeElement === searchInput) return;
  if (e.key === 'ArrowLeft'  && !btnPrevVid.disabled) btnPrevVid.click();
  if (e.key === 'ArrowRight' && !btnNextVid.disabled) btnNextVid.click();
  if (e.key === ' ') {
    e.preventDefault();
    videoPlayer.paused ? videoPlayer.play() : videoPlayer.pause();
  }
});
