/**
 * BISINDO Recognition — Frontend JS
 *
 * Alur:
 *  1. Buka WebSocket ke /ws
 *  2. Capture frame dari <video> via <canvas> @ 10fps
 *  3. Kirim base64 JPEG ke backend (WebSocket)
 *  4. Terima JSON hasil: pred, conf, top5, lms, diag
 *  5. Update UI, gambar landmark di canvas overlay
 *  6. Putar TTS satu kali per prediksi baru (jika enabled)
 *  7. Mode pengujian: catat target vs prediksi, ekspor CSV
 *
 * Catatan tampilan:
 *  - Overlay landmark menempel pada wrapper video yang rasio-nya dikunci
 *    ke rasio asli kamera, sehingga landmark tidak bergeser.
 *  - Informasi teknis (state, tangan, pose, top-5) hanya muncul di mode debug.
 */

'use strict';

// ─── Config ──────────────────────────────────────────────────────────────────
// wss:// wajib saat situs disajikan lewat HTTPS (mis. Render).
const WS_PROTOCOL     = location.protocol === 'https:' ? 'wss:' : 'ws:';
const WS_URL          = `${WS_PROTOCOL}//${location.host}/ws`;
const CAPTURE_FPS     = 10;       // frame per detik yang dikirim ke backend
const COUNTDOWN_SEC   = 3;        // hitung mundur sebelum frame mulai dikirim
const REC_MAX_FRAMES  = 150;      // batas aman: 15 detik kirim per sesi rekam
const REC_NO_HAND_MAX = 40;       // batas: 4 detik tanpa tangan → rekam dihentikan
const CAPTURE_WIDTH   = 640;      // lebar frame kiriman (= MP_MIN_WIDTH backend)
const CAPTURE_HEIGHT  = 480;      // tinggi tetap: rasio 4:3, sama dengan data latih
const LETTERBOX_BG    = 'rgb(114,114,114)'; // isi area kosong letterbox
const JPEG_QUALITY    = 0.65;     // kualitas JPEG (lebih kecil = lebih cepat)
const TTS_COOLDOWN_MS = 3000;     // min jeda antar pemutaran TTS (ms)

// MediaPipe POSE_CONNECTIONS (hanya tubuh bagian atas yang relevan)
const POSE_UPPER_CONNECTIONS = [
  [11,13],[13,15],  // bahu-siku-pergelangan kiri
  [12,14],[14,16],  // bahu-siku-pergelangan kanan
  [11,12],          // bahu kiri-kanan
];

// MediaPipe HAND_CONNECTIONS
const HAND_CONNECTIONS = [
  [0,1],[1,2],[2,3],[3,4],           // ibu jari
  [0,5],[5,6],[6,7],[7,8],           // telunjuk
  [0,9],[9,10],[10,11],[11,12],      // tengah
  [0,13],[13,14],[14,15],[15,16],    // manis
  [0,17],[17,18],[18,19],[19,20],    // kelingking
  [5,9],[9,13],[13,17],              // telapak
];

const PLACEHOLDER_IDLE =
  '<span class="ph-icon">🎥</span>' +
  '<p class="ph-title">Kamera belum aktif</p>' +
  '<p class="ph-text">Tekan <strong>Mulai Kamera</strong> untuk memulai</p>';

// ─── State ───────────────────────────────────────────────────────────────────
let ws              = null;
let videoStream     = null;
let captureInterval = null;
let captureCanvas   = null;   // offscreen canvas untuk encoding JPEG
let captureCtx      = null;

// Fase perekaman: 'idle' (kamera saja) → 'countdown' → 'sending' → 'idle'
let recPhase       = 'idle';
let sentFrames     = 0;       // frame terkirim pada sesi rekam berjalan
let sawCollecting  = false;   // backend pernah masuk state COLLECTING?
let countdownSeq   = 0;       // penanda agar hitung mundur lama tidak berjalan terus

// Hasil terbaru dari backend
let lastPred        = '';
let lastConf        = 0;
let lastState       = 'IDLE';
let lastAddedHistory = '';

// TTS
let ttsLastWord     = '';
let ttsLastTime     = 0;

// ─── DOM refs ────────────────────────────────────────────────────────────────
const videoEl        = document.getElementById('videoEl');
const videoWrapper   = document.getElementById('videoWrapper');
const lmCanvas       = document.getElementById('landmarkCanvas');
const lmCtx          = lmCanvas.getContext('2d');
const videoMsg       = document.getElementById('videoMsg');
const btnStart       = document.getElementById('btnStart');
const btnStop        = document.getElementById('btnStop');
const btnRecord      = document.getElementById('btnRecord');
const countdownEl    = document.getElementById('countdown');
const countdownNum   = document.getElementById('countdownNum');
const wsDot          = document.getElementById('wsDot');
const wsDotSmall     = document.getElementById('wsDotSmall');
const wsLabel        = document.getElementById('wsLabel');
const serverState    = document.getElementById('serverState');
const camChip        = document.getElementById('camChip');
const camState       = document.getElementById('camState');
const camDot         = document.getElementById('camDot');
const diagState      = document.getElementById('diagState');
const diagLH         = document.getElementById('diagLH');
const diagRH         = document.getElementById('diagRH');
const diagPose       = document.getElementById('diagPose');
const bufCount       = document.getElementById('bufCount');
const progressFill   = document.getElementById('progressFill');
const diagReason     = document.getElementById('diagReason');
const predWord       = document.getElementById('predWord');
const predConf       = document.getElementById('predConf');
const predHint       = document.getElementById('predHint');
const top5List       = document.getElementById('top5List');
const historyList    = document.getElementById('historyList');
const ttsAudio       = document.getElementById('ttsAudio');
const ttsEnabled     = document.getElementById('ttsEnabled');
const debugBody      = document.getElementById('debugBody');
const btnToggleDebug = document.getElementById('btnToggleDebug');

// ─── WebSocket ────────────────────────────────────────────────────────────────
function connectWS() {
  if (ws && ws.readyState <= WebSocket.OPEN) return;

  ws = new WebSocket(WS_URL);

  ws.onopen = () => {
    setWsStatus('connected', 'Terhubung ke server');
  };

  ws.onclose = () => {
    setWsStatus('disconnected', 'Terputus — mencoba ulang…');
    setTimeout(connectWS, 3000);
  };

  ws.onerror = () => {
    setWsStatus('disconnected', 'Koneksi gagal');
  };

  ws.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }

    if (msg.type === 'result')         handleResult(msg);
    else if (msg.type === 'status')    setWsStatus('connected', msg.message);
    else if (msg.type === 'reset_ok')  diagReason.textContent = 'Buffer direset.';
    else if (msg.type === 'error')     console.warn('[WS Error]', msg.message);
  };
}

function setWsStatus(cls, text) {
  [wsDot, wsDotSmall].forEach(el => { if (el) el.className = `status-dot ${cls}`; });
  // Tampilkan status singkat untuk pengguna, bukan detail pipeline dari server
  const label = cls === 'connected' ? 'Terhubung' : text;
  if (wsLabel)     wsLabel.textContent = label;
  if (serverState) serverState.textContent = label;
}

function sendWS(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(obj));
  }
}

// ─── Camera ──────────────────────────────────────────────────────────────────
async function startCamera() {
  btnStart.disabled = true;
  btnRecord.disabled = true;

  try {
    videoStream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' },
      audio: false,
    });
    videoEl.srcObject = videoStream;
    await videoEl.play();

    // Inisialisasi offscreen canvas untuk JPEG capture.
    // Ukuran mengikuti rasio asli video (bukan 640×480 paksa) supaya tangan
    // tidak melebar/memipih — pipeline training juga selalu menjaga rasio.
    captureCanvas = document.createElement('canvas');
    captureCtx    = captureCanvas.getContext('2d');
    syncCaptureCanvas();

    // Tampilan kamera aktif
    videoWrapper.classList.remove('is-off');
    videoWrapper.classList.add('is-on');
    lmCanvas.classList.remove('is-hidden');
    videoMsg.classList.add('hidden');
    btnStart.classList.add('hidden');
    btnStop.classList.remove('hidden');
    setCamState(true);
    applyVideoAspect();

    // Kamera saja: frame BELUM dikirim. Pengiriman dimulai oleh tombol Rekam Gerakan.
    recPhase = 'idle';
    btnRecord.disabled = false;
    predHint.textContent = 'Kamera aktif. Tekan Rekam Gerakan saat siap.';

  } catch (err) {
    let msg = 'Tidak dapat mengakses kamera.';
    if (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError') {
      msg = '❌ Izin kamera ditolak.\n\n'
          + 'Cara mengizinkan:\n'
          + '• Chrome/Edge: klik ikon kunci/kamera di address bar\n'
          + '• Pilih "Izinkan" untuk kamera\n'
          + '• Muat ulang halaman\n\n'
          + '⚠️ Catatan: Akses kamera memerlukan HTTPS atau localhost.';
    } else if (err.name === 'NotFoundError' || err.name === 'DevicesNotFoundError') {
      msg = '❌ Kamera tidak ditemukan.\n\n'
          + 'Pastikan kamera terhubung dan tidak digunakan aplikasi lain.';
    } else if (err.name === 'NotReadableError' || err.name === 'TrackStartError') {
      msg = '❌ Kamera sedang digunakan aplikasi lain.\n\n'
          + 'Tutup aplikasi lain yang menggunakan kamera, lalu coba lagi.';
    } else if (location.protocol === 'http:' && location.hostname !== 'localhost'
               && location.hostname !== '127.0.0.1') {
      msg = '❌ Kamera tidak dapat diakses melalui HTTP di jaringan publik.\n\n'
          + 'Gunakan HTTPS untuk mengakses kamera dari jaringan.';
    } else {
      msg = '❌ Tidak dapat mengakses kamera: ' + err.message;
    }
    videoWrapper.classList.add('is-off');
    lmCanvas.classList.add('is-hidden');
    videoMsg.classList.remove('hidden');
    videoMsg.innerHTML = '<span class="ph-icon">⚠️</span>'
                       + '<p class="ph-title">Kamera tidak tersedia</p>'
                       + '<p class="ph-text ph-error">' + msg.replace(/\n/g, '<br>') + '</p>';
    setCamState(false, true);
    btnRecord.disabled = true;
    console.error('[Camera Error]', err.name, err.message);
  } finally {
    btnStart.disabled = false;
  }
}

function stopCamera() {
  cancelCountdown();
  if (captureInterval) { clearInterval(captureInterval); captureInterval = null; }
  recPhase = 'idle';
  if (btnRecord) btnRecord.disabled = true;
  if (videoStream)     { videoStream.getTracks().forEach(t => t.stop()); videoStream = null; }
  videoEl.srcObject = null;

  videoWrapper.classList.add('is-off');
  videoWrapper.classList.remove('is-on');
  videoWrapper.style.aspectRatio = '';
  videoWrapper.style.maxWidth = '';
  lmCanvas.classList.add('is-hidden');
  videoMsg.classList.remove('hidden');
  videoMsg.innerHTML = PLACEHOLDER_IDLE;

  btnStart.classList.remove('hidden');
  btnStop.classList.add('hidden');
  setCamState(false);
  resetSession();
}

function setCamState(active, error) {
  if (!camChip) return;
  if (error) {
    camChip.textContent = 'Kamera tidak tersedia';
    camChip.className   = 'chip err';
    camState.textContent = 'Kamera tidak tersedia';
    camDot.className     = 'dot dot-error';
    return;
  }
  camChip.textContent  = active ? 'Kamera aktif' : 'Kamera nonaktif';
  camChip.className    = 'chip' + (active ? ' on' : '');
  camState.textContent = active ? 'Kamera aktif' : 'Kamera nonaktif';
  camDot.className     = 'dot ' + (active ? 'dot-live' : 'dot-idle');
}

/**
 * Kunci rasio wrapper ke rasio asli kamera.
 * Video memakai object-fit: cover dan wrapper memiliki rasio yang sama,
 * sehingga piksel video mengisi wrapper persis dan overlay landmark
 * (yang memakai koordinat ternormalisasi 0–1) tidak bergeser.
 */
function applyVideoAspect() {
  const vw = videoEl.videoWidth;
  const vh = videoEl.videoHeight;
  if (!videoWrapper || !vw || !vh) return;

  const ratio = vw / vh;
  videoWrapper.style.aspectRatio = `${vw} / ${vh}`;

  // Batasi tinggi area kamera ~400px tanpa memotong gambar: lebar maksimum
  // dihitung dari rasio asli, jadi video tetap utuh di dalam kartu kamera.
  videoWrapper.style.maxWidth = `calc(400px * ${ratio.toFixed(4)})`;
}

/**
 * Samakan ukuran offscreen canvas dengan ukuran kiriman tetap 640 × 480.
 *
 * Rasio kiriman dibuat 4:3 (sama dengan video latih Model A: 400 × 300
 * yang di-upscale ke 640 × 480). Frame webcam apa pun (16:9, 4:3, dst.)
 * ditempatkan utuh di tengah dengan letterbox — tidak diregangkan/dipotong.
 *
 * @returns {boolean} true jika ukuran canvas siap dipakai
 */
function syncCaptureCanvas() {
  if (!captureCanvas) return false;

  const vw = videoEl.videoWidth;
  const vh = videoEl.videoHeight;
  if (!vw || !vh) return false;

  if (captureCanvas.width  !== CAPTURE_WIDTH ||
      captureCanvas.height !== CAPTURE_HEIGHT) {
    captureCanvas.width  = CAPTURE_WIDTH;
    captureCanvas.height = CAPTURE_HEIGHT;
  }
  return true;
}

function captureAndSend() {
  if (recPhase !== 'sending') return;          // hanya kirim saat fase rekam
  if (!videoEl.videoWidth || !videoEl.videoHeight) return;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;

  // Pastikan ukuran canvas selalu sesuai rasio video saat ini
  if (!syncCaptureCanvas()) return;

  // Gambar frame dari video ke canvas TANPA mirror (backend juga tidak mirror).
  // Proporsi asli dipertahankan; sisa area diisi warna letterbox.
  const W  = captureCanvas.width;
  const H  = captureCanvas.height;
  const vw = videoEl.videoWidth;
  const vh = videoEl.videoHeight;
  const s  = Math.min(W / vw, H / vh);
  const dw = Math.round(vw * s);
  const dh = Math.round(vh * s);
  const dx = Math.round((W - dw) / 2);
  const dy = Math.round((H - dh) / 2);

  captureCtx.fillStyle = LETTERBOX_BG;
  captureCtx.fillRect(0, 0, W, H);
  captureCtx.drawImage(videoEl, dx, dy, dw, dh);
  const b64 = captureCanvas.toDataURL('image/jpeg', JPEG_QUALITY);
  sendWS({ type: 'frame', data: b64 });
  sentFrames += 1;
}

// ─── Perekaman satu gerakan (hitung mundur → kirim frame) ────────────────────
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function showCountdown(n) {
  if (!countdownEl) return;
  countdownNum.textContent = String(n);
  countdownEl.classList.remove('hidden');
}

function hideCountdown() {
  if (countdownEl) countdownEl.classList.add('hidden');
}

function cancelCountdown() {
  countdownSeq += 1;          // membatalkan loop hitung mundur yang sedang jalan
  hideCountdown();
}

function stopSending() {
  if (captureInterval) { clearInterval(captureInterval); captureInterval = null; }
  recPhase = 'idle';
  if (btnRecord) btnRecord.disabled = !videoStream;
}

async function startRecording() {
  if (!videoStream || recPhase !== 'idle') return;

  btnRecord.disabled = true;
  recPhase = 'countdown';
  const mySeq = ++countdownSeq;

  // 1) Reset buffer backend + tampilan sebelum hitung mundur
  resetSession();
  predHint.textContent = 'Bersiap… gerakan dimulai setelah hitung mundur.';

  // 2) Hitung mundur 3-2-1
  for (let n = COUNTDOWN_SEC; n >= 1; n--) {
    showCountdown(n);
    await sleep(1000);
    if (countdownSeq !== mySeq) { hideCountdown(); return; }   // dibatalkan
  }
  hideCountdown();

  // 3) Mulai kirim frame
  sentFrames    = 0;
  sawCollecting = false;
  recPhase      = 'sending';
  predHint.textContent = 'Merekam gerakan… tahan hingga selesai.';
  captureInterval = setInterval(captureAndSend, 1000 / CAPTURE_FPS);
}

// Pesan singkat hasil akhir sesi rekam
function describeResult(r) {
  if (r.pred) return 'Gerakan berhasil dikenali';
  const reason = r.reason || '';
  if (reason.indexOf('Confidence') >= 0 || reason.indexOf('tidak ditampilkan') >= 0)
    return 'Gerakan tidak dikenali (keyakinan rendah). Tekan Rekam Gerakan untuk mencoba lagi.';
  if (reason.indexOf('Prediksi gagal') >= 0)
    return 'Prediksi gagal diproses. Tekan Rekam Gerakan untuk mencoba lagi.';
  if (reason.indexOf('Tangan hilang') >= 0)
    return 'Tangan hilang terlalu cepat. Tekan Rekam Gerakan untuk mencoba lagi.';
  return 'Rekaman selesai tanpa hasil. Tekan Rekam Gerakan untuk mencoba lagi.';
}

function resetSession() {
  sendWS({ type: 'reset' });
  lastPred = '';
  lastConf = 0;
  updatePredictionDisplay('—', null, 'Tekan Mulai Kamera, lalu lakukan gerakan BISINDO.');
  top5List.innerHTML = '<p class="top5-empty">Belum ada prediksi</p>';
  clearLandmarks();
}

// ─── Handle hasil dari backend ────────────────────────────────────────────────
function handleResult(r) {
  lastState = r.state;
  lastPred  = r.pred || '';
  lastConf  = r.conf || 0;

  // ── Diagnostik (hanya terlihat di mode debug)
  setDiag(diagState, r.state, true);
  setIndicator(diagLH,   r.lh);
  setIndicator(diagRH,   r.rh);
  setIndicator(diagPose, r.pose);

  // ── Buffer progress (buf = frame terkumpul, target = MAX_BUFFER_FRAMES)
  const bufDisplay = r.hand_active != null
    ? `${r.hand_active} aktif / ${r.buf} frame`
    : `${r.buf} frame`;
  const pct = r.target ? Math.min(100, (r.buf / r.target) * 100) : 0;
  progressFill.style.width = pct + '%';
  bufCount.textContent     = bufDisplay;

  if (r.reason) diagReason.textContent = r.reason;

  // ── Warna progress bar berdasarkan state
  progressFill.className = 'progress-fill';
  if (r.state === 'COLLECTING')  progressFill.classList.add('state-collecting');
  if (r.state === 'COOLDOWN')    progressFill.classList.add('state-cooldown');

  // ── Prediksi & riwayat
  if (r.pred) {
    updatePredictionDisplay(r.pred, r.conf, 'Gerakan berhasil dikenali');
    tryTTS(r.pred);
    if (r.pred !== lastAddedHistory) {
      addHistory(r.pred, r.conf);
      lastAddedHistory = r.pred;
    }
  } else if (r.state === 'IDLE') {
    updatePredictionDisplay('—', null, 'Menunggu gerakan tangan…');
    lastAddedHistory = '';
  } else if (r.state === 'COLLECTING') {
    updatePredictionDisplay('—', null, 'Merekam gerakan… tahan hingga selesai');
  }

  // ── Top-5 (debug)
  if (r.top5 && r.top5.length > 0) {
    renderTop5(r.top5);
  }

  // ── Landmark
  if (r.lms) {
    drawLandmarks(r.lms, r.fw, r.fh);
  }

  // ── Akhir sesi rekam: berhenti mengirim sampai tombol ditekan lagi
  if (recPhase === 'sending') {
    if (r.state === 'COLLECTING') sawCollecting = true;

    const selesai = (r.state === 'COOLDOWN')                       // prediksi selesai (diterima / ditolak)
                 || (sawCollecting && r.state === 'IDLE');         // tangan hilang terlalu awal → buffer direset

    if (selesai) {
      const hint = describeResult(r);
      if (!r.pred) updatePredictionDisplay('—', null, hint);
      else predHint.textContent = hint;
      stopSending();
    } else if (!sawCollecting && sentFrames >= REC_NO_HAND_MAX) {
      updatePredictionDisplay('—', null,
        'Tangan tidak terdeteksi. Tekan Rekam Gerakan untuk mencoba lagi.');
      stopSending();
    } else if (sentFrames >= REC_MAX_FRAMES) {
      stopSending();
      predHint.textContent = 'Batas waktu rekam habis. Tekan Rekam Gerakan untuk mencoba lagi.';
    }
  }

}

// ─── UI helpers ──────────────────────────────────────────────────────────────
function setDiag(el, value, isState) {
  el.textContent = value;
  if (isState) {
    el.className = 'diag-val state-badge state-' + String(value).toLowerCase();
  }
}

function setIndicator(el, ok) {
  el.textContent = ok ? '✓ OK' : '—';
  el.className   = 'diag-val ' + (ok ? 'ok' : 'err');
}

function updatePredictionDisplay(word, conf, hint) {
  const empty = (word === '—' || word === '' || !word);
  predWord.textContent = empty ? '—' : word;
  predWord.className   = 'pred-word';

  if (empty) {
    predWord.classList.add('waiting');
    predConf.textContent = '—';
  } else {
    if (conf !== null && conf < 0.80) predWord.classList.add('low-conf');
    predConf.textContent = conf != null ? (conf * 100).toFixed(1) + '%' : '—';
  }

  if (hint != null) predHint.textContent = hint;
}

function renderTop5(top5) {
  top5List.innerHTML = '';
  top5.forEach((item, i) => {
    const div = document.createElement('div');
    div.className = 'top5-item';
    const pct = (item.conf * 100).toFixed(1);
    div.innerHTML = `
      <span class="top5-label" title="${item.label}">${item.label}</span>
      <div class="top5-bar-wrap">
        <div class="top5-bar ${i === 0 ? 'top' : ''}" style="width:${pct}%"></div>
      </div>
      <span class="top5-pct">${pct}%</span>
    `;
    top5List.appendChild(div);
  });
}

function addHistory(word, conf) {
  const time = new Date().toLocaleTimeString('id-ID', {
    hour: '2-digit', minute: '2-digit', second: '2-digit'
  });

  const item = document.createElement('div');
  item.className = 'history-item';
  item.innerHTML = `
    <span class="history-word">${word}</span>
    <span class="history-conf">${(conf * 100).toFixed(1)}%</span>
    <span class="history-time">${time}</span>
  `;

  const emptyMsg = historyList.querySelector('.empty-msg');
  if (emptyMsg) emptyMsg.remove();

  historyList.prepend(item);
}

function clearHistory() {
  historyList.innerHTML = '<p class="empty-msg">Belum ada riwayat</p>';
  lastAddedHistory = '';
}

// ─── Landmark drawing ─────────────────────────────────────────────────────────
function syncCanvasSize() {
  const rect = videoWrapper.getBoundingClientRect();
  const w = Math.round(rect.width);
  const h = Math.round(rect.height);
  if (w && h && (lmCanvas.width !== w || lmCanvas.height !== h)) {
    lmCanvas.width  = w;
    lmCanvas.height = h;
  }
}

function drawLandmarks(lms) {
  syncCanvasSize();
  const W = lmCanvas.width;
  const H = lmCanvas.height;
  if (!W || !H) return;

  lmCtx.clearRect(0, 0, W, H);

  // Koreksi letterbox: landmark dinormalisasi pada frame kiriman 640×480 yang
  // berisi video utuh di tengah + bingkai. Overlay digambar selebar videoEl,
  // jadi posisi harus dipetakan ulang ke area gambar yang terlihat.
  let rect = null;
  const vw = videoEl.videoWidth, vh = videoEl.videoHeight;
  if (vw && vh) {
    const s  = Math.min(CAPTURE_WIDTH / vw, CAPTURE_HEIGHT / vh);
    const dw = vw * s, dh = vh * s;
    rect = {dx: (CAPTURE_WIDTH - dw) / 2, dy: (CAPTURE_HEIGHT - dh) / 2,
            dw, dh};
  }

  // Landmark ternormalisasi 0–1 (pada frame 640×480) → koordinat overlay
  function lmPt(lm) {
    if (!rect) return [lm[0] * W, lm[1] * H];
    const nx = (lm[0] * CAPTURE_WIDTH  - rect.dx) / rect.dw;
    const ny = (lm[1] * CAPTURE_HEIGHT - rect.dy) / rect.dh;
    return [nx * W, ny * H];
  }

  function drawConnections(lmArr, connections, color, lineW) {
    lmCtx.strokeStyle = color;
    lmCtx.lineWidth   = lineW;
    lmCtx.lineCap     = 'round';
    connections.forEach(([a, b]) => {
      if (!lmArr[a] || !lmArr[b]) return;
      const [ax, ay] = lmPt(lmArr[a]);
      const [bx, by] = lmPt(lmArr[b]);
      lmCtx.beginPath();
      lmCtx.moveTo(ax, ay);
      lmCtx.lineTo(bx, by);
      lmCtx.stroke();
    });
  }

  function drawDots(lmArr, color, radius) {
    lmCtx.fillStyle = color;
    lmArr.forEach(lm => {
      const [x, y] = lmPt(lm);
      lmCtx.beginPath();
      lmCtx.arc(x, y, radius, 0, Math.PI * 2);
      lmCtx.fill();
    });
  }

  // Wajah — TAMPILAN SAJA, tidak dipakai sebagai fitur Model A.
  // Titik kecil & transparan agar tidak menutupi gambar pengguna.
  if (lms.face) {
    drawDots(lms.face, 'rgba(255,255,255,0.35)', 1.1);
  }

  // Pose (hanya tubuh bagian atas)
  if (lms.pose) {
    drawConnections(lms.pose, POSE_UPPER_CONNECTIONS, 'rgba(96,165,250,0.7)', 2);
    const L = lms.pose[11], R = lms.pose[12];
    if (L && R) {
      const mx = ((L[0] + R[0]) / 2) * W;
      const my = ((L[1] + R[1]) / 2) * H;
      lmCtx.beginPath();
      lmCtx.arc(mx, my, 5, 0, Math.PI * 2);
      lmCtx.fillStyle = 'rgba(239,68,68,0.85)';
      lmCtx.fill();
    }
    POSE_LANDMARKS_IDX_JS.forEach(i => {
      if (!lms.pose[i]) return;
      const [x, y] = lmPt(lms.pose[i]);
      lmCtx.beginPath();
      lmCtx.arc(x, y, 3.5, 0, Math.PI * 2);
      lmCtx.fillStyle = 'rgba(147,197,253,0.85)';
      lmCtx.fill();
    });
  }

  // Tangan kiri
  if (lms.left_hand) {
    drawConnections(lms.left_hand, HAND_CONNECTIONS, 'rgba(16,185,129,0.75)', 1.5);
    drawDots(lms.left_hand, 'rgba(52,211,153,0.9)', 2.5);
  }

  // Tangan kanan
  if (lms.right_hand) {
    drawConnections(lms.right_hand, HAND_CONNECTIONS, 'rgba(251,191,36,0.75)', 1.5);
    drawDots(lms.right_hand, 'rgba(252,211,77,0.9)', 2.5);
  }
}

function clearLandmarks() {
  if (lmCtx) lmCtx.clearRect(0, 0, lmCanvas.width, lmCanvas.height);
}

const POSE_LANDMARKS_IDX_JS = [11, 12, 13, 14, 15, 16];

// ─── TTS ──────────────────────────────────────────────────────────────────────
function tryTTS(word) {
  if (!ttsEnabled.checked) return;
  if (!word) return;
  const now = Date.now();
  if (word === ttsLastWord && now - ttsLastTime < TTS_COOLDOWN_MS) return;

  ttsLastWord = word;
  ttsLastTime = now;

  // Request audio dari backend
  const url = `/tts/${encodeURIComponent(word)}?t=${now}`;
  ttsAudio.pause();
  ttsAudio.src = url;
  ttsAudio.load();
  ttsAudio.play().catch(e => {
    console.warn('[TTS] Autoplay diblokir:', e.message);
  });
}

// ─── Mode debug (tersembunyi default) ────────────────────────────────────────
function setDebug(open) {
  debugBody.hidden = !open;
  btnToggleDebug.classList.toggle('open', open);
  btnToggleDebug.setAttribute('aria-expanded', String(open));
}

btnToggleDebug.addEventListener('click', () => setDebug(debugBody.hidden));

// ─── Tombol kamera ───────────────────────────────────────────────────────────
btnStart.addEventListener('click', startCamera);
btnStop.addEventListener('click', stopCamera);
if (btnRecord) btnRecord.addEventListener('click', startRecording);
document.getElementById('btnReset').addEventListener('click', () => {
  cancelCountdown();
  stopSending();
  resetSession();
});
document.getElementById('btnClearHistory').addEventListener('click', clearHistory);

// ─── Responsive canvas resize ─────────────────────────────────────────────────
window.addEventListener('resize', () => {
  syncCanvasSize();
  if (videoStream) applyVideoAspect();
});

videoEl.addEventListener('loadedmetadata', () => {
  applyVideoAspect();
  syncCaptureCanvas();
});

connectWS();
