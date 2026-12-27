"""
==============================================================================
app.py — BISINDO Recognition (MODE PUBLIK, siap deploy)
==============================================================================

Aplikasi FastAPI untuk pengenalan BISINDO 40 kosakata secara real-time.

Model : LSTM 96 fitur, input (None, 30, 96), 40 kelas
        models/model.h5
        models/scaler.pkl
        models/class_names.pkl

Frontend : website/templates/ + website/static/
Video    : media/video_contoh/<kelas>/<file>.mp4

Endpoint publik:
    GET  /                      halaman beranda (kamera + hasil + TTS)
    GET  /panduan-gerakan       panduan 40 kosakata (video contoh)
    GET  /api/video-manifest    daftar kelas dan video contoh
    GET  /api/video/{kelas}/{file}  file video contoh
    GET  /classes               daftar 40 kelas
    GET  /tts/{kata}            audio TTS (hanya untuk kelas yang dikenal)
    GET  /health                health check (dipakai Render)
    WS   /ws                    streaming frame webcam

Endpoint opsional (nonaktif kecuali BISINDO_INFO_TOKEN diisi):
    GET  /api/model-info        ringkasan artefak model

CATATAN PRIVASI:
    Frame kamera dikirim ke server hanya untuk ekstraksi fitur dan prediksi.
    Frame TIDAK disimpan. Tidak ada penulisan sekuens atau hasil uji ke disk.

Konfigurasi (environment variable):
    PORT                 port HTTP (dipakai Render)
    BISINDO_SEGMENTASI   '0' mematikan segmentasi gerakan (default di paket ini)
    BISINDO_THRESHOLD    ambang confidence (default 0.80)
    BISINDO_FACE_VIZ     '0' mematikan landmark wajah (default '1')
    MODEL_DIR            folder model (default: ./models)
    VIDEO_DIR            folder video contoh (default: ./media/video_contoh)
    TTS_CACHE_DIR        folder cache audio TTS (default: <tmp>/bisindo_tts)
    BISINDO_MAX_SESSIONS batas koneksi webcam bersamaan (default 4)
    BISINDO_MAX_FRAME_KB batas ukuran frame setelah decode (default 700)
    BISINDO_INFO_TOKEN   token untuk membuka /api/model-info
==============================================================================
"""

import os
import json
import time
import base64
import asyncio
import hashlib
import tempfile
import numpy as np
import cv2

from fastapi import FastAPI, WebSocket, WebSocketDisconnect, Request, HTTPException
from fastapi.responses import FileResponse, JSONResponse, HTMLResponse
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates
from contextlib import asynccontextmanager
from concurrent.futures import ThreadPoolExecutor

# ─── Path (semua relatif terhadap lokasi file ini) ────────────────────────────
APP_DIR       = os.path.dirname(os.path.abspath(__file__))

MODEL_DIR     = os.environ.get('MODEL_DIR', os.path.join(APP_DIR, 'models'))
MODEL_PATH    = os.path.join(MODEL_DIR, 'model.h5')
SCALER_PATH   = os.path.join(MODEL_DIR, 'scaler.pkl')
LABELS_PATH   = os.path.join(MODEL_DIR, 'class_names.pkl')

TEMPLATES_DIR = os.path.join(APP_DIR, 'website', 'templates')
STATIC_DIR    = os.path.join(APP_DIR, 'website', 'static')
TTS_CACHE     = os.environ.get(
    'TTS_CACHE_DIR', os.path.join(tempfile.gettempdir(), 'bisindo_tts'))
VIDEO_DIR     = os.environ.get(
    'VIDEO_DIR', os.path.join(APP_DIR, 'media', 'video_contoh'))
VIDEO_MANIFEST_PATH = os.path.join(STATIC_DIR, 'data', 'video_manifest.json')

os.makedirs(TTS_CACHE, exist_ok=True)

# ─── Parameter pipeline (IDENTIK dengan ekstraksi_fitur.py) ──────────────────
SEQUENCE_LENGTH      = 30
PREDICTION_THRESHOLD = float(os.environ.get('BISINDO_THRESHOLD', '0.80'))
MP_MIN_WIDTH         = 640
POSE_LANDMARKS_IDX   = [11, 12, 13, 14, 15, 16]

FACE_VIZ = os.environ.get('BISINDO_FACE_VIZ', '1').strip() != '0'

NO_HAND_END       = 8
MAX_BUFFER_FRAMES = 90
MIN_BUFFER_FRAMES = 15
HAND_STREAK_START = 5
COOLDOWN_FRAMES   = 50

# Segmentasi gerakan (potong_window30). Dimatikan lewat BISINDO_SEGMENTASI=0.
SEGMENTASI_AKTIF   = os.environ.get('BISINDO_SEGMENTASI', '0').strip() != '0'
SEG_JENDELA_GERAK  = 5
SEG_AMBANG_MIN     = 0.08
SEG_AMBANG_RELATIF = 0.25
SEG_HOLD           = 2
SEG_MARGIN         = 2
SEG_MIN_KEEP       = 12
SEG_MAX_TRIM_FRAC  = 0.65
SEG_WINDOW         = SEQUENCE_LENGTH

TTS_VOICE = "id-ID-ArdiNeural"

# ─── Batas pelayanan publik ──────────────────────────────────────────────────
MAX_SESSIONS  = int(os.environ.get('BISINDO_MAX_SESSIONS', '4'))
MAX_FRAME_KB  = int(os.environ.get('BISINDO_MAX_FRAME_KB', '700'))
# Batas panjang base64 (≈ 4/3 dari ukuran byte + margin data URL)
MAX_B64_CHARS = int(MAX_FRAME_KB * 1024 * 4 / 3) + 4096
INFO_TOKEN    = os.environ.get('BISINDO_INFO_TOKEN', '').strip()

# ─── Variabel global artefak (dimuat sekali saat startup) ─────────────────────
_model       = None
_scaler      = None
_class_names = None
_executor    = ThreadPoolExecutor(max_workers=4)
_active_ws   = 0        # jumlah sesi webcam aktif saat ini
_video_manifest: dict = {}


def _load_artifacts():
    """Muat model TensorFlow, scaler, dan daftar kelas.

    Dipanggil SATU KALI saat startup lewat lifespan. Prediksi memakai objek
    global ini sehingga model tidak dimuat ulang per frame atau per koneksi.
    """
    global _model, _scaler, _class_names
    import tensorflow as tf
    import pickle

    missing = [p for p in [MODEL_PATH, SCALER_PATH, LABELS_PATH]
               if not os.path.exists(p)]
    if missing:
        raise RuntimeError(
            "Artefak tidak ditemukan:\n" +
            "\n".join(f"  {p}" for p in missing))

    _model = tf.keras.models.load_model(MODEL_PATH)
    with open(SCALER_PATH, 'rb') as f:
        _scaler = pickle.load(f)
    with open(LABELS_PATH, 'rb') as f:
        _class_names = pickle.load(f)

    print(f"[OK] Model   : {MODEL_PATH}")
    print(f"[OK] Scaler  : {SCALER_PATH}")
    print(f"[OK] Label   : {len(_class_names)} kelas — {_class_names[:5]} ...")
    print(f"[OK] Input   : {_model.input_shape}")

    # Pagar kesesuaian konfigurasi final 96 fitur.
    assert tuple(_model.input_shape) == (None, SEQUENCE_LENGTH, 96), \
        f'Input model bukan (None,{SEQUENCE_LENGTH},96): {_model.input_shape}'
    assert int(_scaler.n_features_in_) == 96, \
        f'Scaler bukan 96 fitur: {_scaler.n_features_in_}'
    assert len(_class_names) == 40, \
        f'Jumlah kelas bukan 40: {len(_class_names)}'
    print(f"[OK] Cek     : input (None,{SEQUENCE_LENGTH},96), scaler 96 fitur, "
          f"{len(_class_names)} kelas")


# ─── MediaPipe ────────────────────────────────────────────────────────────────
import mediapipe as mp
mp_holistic_mod = mp.solutions.holistic


# =============================================================================
# PIPELINE EKSTRAKSI FITUR (IDENTIK dengan ekstraksi_fitur.py)
# =============================================================================

def _get_ref_and_scale(results, image_shape):
    """Midpoint bahu dan jarak antar bahu untuk normalisasi."""
    if results.pose_landmarks:
        L  = results.pose_landmarks.landmark[mp_holistic_mod.PoseLandmark.LEFT_SHOULDER]
        R  = results.pose_landmarks.landmark[mp_holistic_mod.PoseLandmark.RIGHT_SHOULDER]
        lx = L.x * image_shape[1];  ly = L.y * image_shape[0]
        rx = R.x * image_shape[1];  ry = R.y * image_shape[0]
        dist = max(np.sqrt((lx - rx) ** 2 + (ly - ry) ** 2), 1.0)
        return np.array([(lx + rx) / 2, (ly + ry) / 2]), dist
    return np.array([image_shape[1] / 2, image_shape[0] / 2]), 100.0


def _extract_keypoints(results, image_shape, prev_ref=None, prev_scale=None):
    """Ekstrak 96 fitur per frame (identik dengan extract_keypoints training)."""
    ref, scale = _get_ref_and_scale(results, image_shape)
    if not results.pose_landmarks and prev_ref is not None:
        ref, scale = prev_ref, prev_scale

    pose = np.zeros(len(POSE_LANDMARKS_IDX) * 2)
    if results.pose_landmarks:
        pts = np.array([
            [results.pose_landmarks.landmark[i].x * image_shape[1],
             results.pose_landmarks.landmark[i].y * image_shape[0]]
            for i in POSE_LANDMARKS_IDX
        ])
        pose = ((pts - ref) / scale).flatten()

    def hand_feat(hand_lms):
        lms   = hand_lms.landmark
        wrist = np.array([lms[0].x * image_shape[1], lms[0].y * image_shape[0]])
        mcp   = np.array([lms[9].x * image_shape[1], lms[9].y * image_shape[0]])
        hs    = max(np.linalg.norm(wrist - mcp), 1.0)
        wg    = (wrist - ref) / scale
        local = np.array([
            ((np.array([lm.x * image_shape[1], lm.y * image_shape[0]]) - wrist) / hs)
            for lm in lms[1:]
        ]).flatten()
        return np.concatenate([wg, local])   # 42 fitur

    lh = hand_feat(results.left_hand_landmarks)  if results.left_hand_landmarks  else np.zeros(42)
    rh = hand_feat(results.right_hand_landmarks) if results.right_hand_landmarks else np.zeros(42)

    return np.concatenate([pose, lh, rh]), ref, scale   # (96,)


def _serialize_landmarks(results):
    """Landmark ternormalisasi (0-1) untuk digambar di frontend. Bukan fitur model."""
    out = {}
    if results.pose_landmarks:
        out['pose'] = [
            [round(lm.x, 4), round(lm.y, 4), round(lm.visibility, 2)]
            for lm in results.pose_landmarks.landmark
        ]
    if results.left_hand_landmarks:
        out['left_hand'] = [
            [round(lm.x, 4), round(lm.y, 4)]
            for lm in results.left_hand_landmarks.landmark
        ]
    if results.right_hand_landmarks:
        out['right_hand'] = [
            [round(lm.x, 4), round(lm.y, 4)]
            for lm in results.right_hand_landmarks.landmark
        ]
    # Wajah hanya untuk overlay (tidak masuk fitur model), disubsampel tiap 4 titik.
    if getattr(results, 'face_landmarks', None):
        out['face'] = [
            [round(lm.x, 4), round(lm.y, 4)]
            for lm in results.face_landmarks.landmark[::4]
        ]
    return out


# =============================================================================
# STATE MACHINE PER SESI WEBSOCKET
# =============================================================================

STATE_IDLE       = 'IDLE'
STATE_COLLECTING = 'COLLECTING'
STATE_FINISHING  = 'FINISHING'
STATE_COOLDOWN   = 'COOLDOWN'


def _make_session(holistic_instance):
    """State untuk SATU koneksi WebSocket.

    Setiap koneksi membuat dict ini sendiri, sehingga buffer, state machine,
    dan hasil prediksi satu pengguna tidak tercampur dengan pengguna lain.
    """
    return {
        'holistic':    holistic_instance,
        'state':       STATE_IDLE,
        'all_frames':  [],
        'hand_flags':  [],
        'prev_ref':    None,
        'prev_scale':  None,
        'pre_frames':  [],
        'hand_streak': 0,
        'no_hand_cnt': 0,
        'cooldown':    0,
        'last_pred':   '',
        'last_conf':   0.0,
        'last_preds':  None,
    }


def _reset_session(sess):
    """Reset state machine ke IDLE tanpa menutup koneksi holistic."""
    sess.update({
        'state':       STATE_IDLE,
        'all_frames':  [],
        'hand_flags':  [],
        'prev_ref':    None,
        'prev_scale':  None,
        'pre_frames':  [],
        'hand_streak': 0,
        'no_hand_cnt': 0,
        'cooldown':    0,
        'last_pred':   '',
        'last_conf':   0.0,
        'last_preds':  None,
    })


# =============================================================================
# SEGMENTASI GERAKAN (potong_window30)
# =============================================================================
_IDX_WG_LH  = slice(12, 14)
_IDX_LOC_LH = slice(14, 54)
_IDX_WG_RH  = slice(54, 56)
_IDX_LOC_RH = slice(56, 96)


def _tangan_terdeteksi(kp):
    lh = np.any(kp[:, _IDX_LOC_LH] != 0, axis=1)
    rh = np.any(kp[:, _IDX_LOC_RH] != 0, axis=1)
    return lh, rh


def _pergeseran_bersih(kp, w=SEG_JENDELA_GERAK):
    n = len(kp)
    s = np.zeros(n)
    if n < 2:
        return s
    lh_ok, rh_ok = _tangan_terdeteksi(kp)
    for t in range(1, n):
        k = max(0, t - w)
        if t == k:
            continue
        kandidat = []
        for ok, iw, il in ((lh_ok, _IDX_WG_LH, _IDX_LOC_LH),
                           (rh_ok, _IDX_WG_RH, _IDX_LOC_RH)):
            if ok[t] and ok[k]:
                wg  = float(np.linalg.norm(kp[t, iw] - kp[k, iw]))
                a   = kp[t, il].reshape(20, 2)
                b   = kp[k, il].reshape(20, 2)
                btk = float(np.linalg.norm(a - b, axis=1).mean())
                kandidat.append((wg + 0.5 * btk) / (t - k))
        if kandidat:
            s[t] = max(kandidat)
    return s


def _haluskan_gerak(s, k=3):
    if len(s) < k or k < 3:
        return s.copy()
    half = k // 2
    out  = np.empty_like(s)
    for i in range(len(s)):
        lo = max(0, i - half)
        hi = min(len(s), i + half + 1)
        out[i] = np.median(s[lo:hi])
    return out


def _rentang_aktif(seg, ambang, hold=SEG_HOLD):
    act = seg > ambang
    ok  = np.zeros(len(act), dtype=bool)
    for i in range(len(act)):
        lo = max(0, i - hold + 1)
        hi = min(len(act), i + hold)
        if int(act[lo:hi].sum()) >= hold:
            ok[i] = True
    idx = np.where(ok)[0]
    if len(idx) == 0:
        return None
    return int(idx[0]), int(idx[-1])


def _jendela_gerak(net, lo, hi, panjang=SEG_WINDOW):
    if hi - lo <= panjang:
        return lo, hi
    seg   = _haluskan_gerak(net, 3)[lo:hi]
    bobot = float(seg.sum())
    if bobot > 0:
        pusat = lo + float((np.arange(len(seg)) * seg).sum() / bobot)
    else:
        pusat = lo + (hi - lo - 1) / 2
    start = int(round(pusat - panjang / 2))
    start = max(lo, min(start, hi - panjang))
    return start, start + panjang


def _potong_diam(net, lo, hi):
    raw = net[lo:hi]
    if len(raw) < 3:
        return lo, hi, False

    seg    = _haluskan_gerak(raw, 3)
    p90    = float(np.percentile(seg[1:], 90)) if len(seg) > 1 else 0.0
    ambang = max(SEG_AMBANG_MIN, SEG_AMBANG_RELATIF * p90)
    b      = _rentang_aktif(seg, ambang, SEG_HOLD)
    if b is None:
        return lo, hi, False

    start = lo + max(0, b[0] - SEG_MARGIN)
    end   = lo + min(len(seg), b[1] + 1 + SEG_MARGIN)

    if end - start < SEG_MIN_KEEP:
        return lo, hi, False
    if (start - lo) + (hi - end) > SEG_MAX_TRIM_FRAC * max(1, hi - lo):
        return lo, hi, False
    return start, end, True


def _segmentasi_crop(frames, hand_flags, crop_start, crop_end):
    lo, hi = crop_start, crop_end
    if not SEGMENTASI_AKTIF:
        return lo, hi, 'nonaktif'
    if hi - lo < SEG_MIN_KEEP or len(frames) < 3:
        return lo, hi, 'fallback'

    net = _pergeseran_bersih(np.asarray(frames, dtype=np.float64))

    trim_lo, trim_hi, _ = _potong_diam(net, lo, hi)
    win_lo, win_hi = _jendela_gerak(net, trim_lo, trim_hi)

    if (win_lo, win_hi) == (lo, hi):
        mode = 'fallback'
    elif win_hi - win_lo == SEG_WINDOW and (trim_hi - trim_lo) > SEG_WINDOW:
        mode = 'jendela30'
    else:
        mode = 'potong'
    return win_lo, win_hi, mode


def _run_prediction(sess) -> str:
    """Crop buffer ke rentang tangan aktif, sampling 30 frame, lalu prediksi.

    Model global dipakai ulang (tidak dimuat per prediksi). Tidak ada sekuens
    atau hasil yang ditulis ke disk.
    """
    frames     = sess['all_frames']
    hand_flags = sess['hand_flags']
    total_buf  = len(frames)

    hand_indices = [i for i, h in enumerate(hand_flags[:total_buf]) if h]

    crop_start = 0
    crop_end   = total_buf
    if len(hand_indices) >= 5:
        crop_start = hand_indices[0]
        crop_end   = hand_indices[-1] + 1

    crop_start = max(0, min(crop_start, total_buf))
    crop_end   = max(crop_start, min(crop_end, total_buf))

    if total_buf:
        crop_start, crop_end, _ = _segmentasi_crop(
            frames, hand_flags[:total_buf], crop_start, crop_end)

    crop = frames[crop_start:crop_end]
    n    = len(crop)
    if n == 0:
        return 'Buffer kosong — prediksi dibatalkan'

    idx     = np.linspace(0, n - 1, SEQUENCE_LENGTH).astype(int)
    sampled = np.array([crop[i] for i in idx])          # (30, 96)

    try:
        scaled = _scaler.transform(sampled)
        preds  = _model.predict(np.expand_dims(scaled, 0), verbose=0)[0]
        conf   = float(np.max(preds))
        pred   = _class_names[int(np.argmax(preds))]
    except Exception as e:
        # Kegagalan satu prediksi tidak boleh memutus koneksi WebSocket.
        print(f'[Prediction Error] {type(e).__name__}: {e}')
        sess['last_preds'] = None
        sess['last_conf']  = 0.0
        sess['last_pred']  = ''
        sess['cooldown']   = COOLDOWN_FRAMES
        sess['state']      = STATE_COOLDOWN
        return f'Prediksi gagal ({type(e).__name__}) — sesi dilanjutkan'

    sess['last_preds'] = preds.tolist()
    sess['last_conf']  = conf
    sess['last_pred']  = pred if conf >= PREDICTION_THRESHOLD else ''

    sess['cooldown'] = COOLDOWN_FRAMES
    sess['state']    = STATE_COOLDOWN

    if conf >= PREDICTION_THRESHOLD:
        return f'Prediksi: {pred} ({conf:.1%})'
    return f'Confidence {conf:.1%} < {PREDICTION_THRESHOLD:.0%} — tidak ditampilkan'


def _process_frame(frame_bytes: bytes, sess: dict) -> dict:
    """Proses satu frame JPEG dari WebSocket (dijalankan di thread pool)."""
    nparr = np.frombuffer(frame_bytes, np.uint8)
    frame = cv2.imdecode(nparr, cv2.IMREAD_COLOR)
    if frame is None:
        return {'error': 'Gagal mendekode gambar dari browser'}

    h, w = frame.shape[:2]
    if w < MP_MIN_WIDTH:
        sf    = MP_MIN_WIDTH / w
        frame = cv2.resize(frame, (MP_MIN_WIDTH, int(h * sf)))

    rgb     = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
    results = sess['holistic'].process(rgb)

    lh_ok   = results.left_hand_landmarks  is not None
    rh_ok   = results.right_hand_landmarks is not None
    pose_ok = results.pose_landmarks        is not None
    hands   = lh_ok or rh_ok

    kp, ref, scale = _extract_keypoints(
        results, frame.shape, sess['prev_ref'], sess['prev_scale'])
    sess['prev_ref']   = ref
    sess['prev_scale'] = scale

    reason = ''
    state  = sess['state']

    if state == STATE_IDLE:
        sess['hand_streak'] = sess['hand_streak'] + 1 if hands else 0
        # Simpan frame awal gerakan supaya tidak terbuang
        sess['pre_frames'] = sess.get('pre_frames', []) + [kp] if hands else []
        if sess['hand_streak'] >= HAND_STREAK_START:
            sess['all_frames']  = sess.pop('pre_frames')
            sess['hand_flags']  = [True] * len(sess['all_frames'])
            sess['hand_streak'] = 0
            sess['no_hand_cnt'] = 0
            sess['state']       = STATE_COLLECTING
            reason = 'Tangan stabil — mulai perekaman'
        else:
            reason = f'Menunggu tangan ({sess["hand_streak"]}/{HAND_STREAK_START})'

    elif state == STATE_COLLECTING:
        sess['all_frames'].append(kp)
        sess['hand_flags'].append(bool(hands))

        if hands:
            sess['no_hand_cnt'] = 0
        else:
            sess['no_hand_cnt'] += 1

        n = len(sess['all_frames'])

        if sess['no_hand_cnt'] >= NO_HAND_END:
            if n >= MIN_BUFFER_FRAMES:
                reason = _run_prediction(sess)
            else:
                _reset_session(sess)
                reason = f'Tangan hilang terlalu awal ({n} frame < {MIN_BUFFER_FRAMES}) — reset'
        elif n >= MAX_BUFFER_FRAMES:
            reason = _run_prediction(sess)
        else:
            hand_active = sum(sess['hand_flags'])
            reason = f'Merekam: {n} frame, {hand_active} aktif, no_hand={sess["no_hand_cnt"]}'

    elif state == STATE_FINISHING:
        reason = _run_prediction(sess)

    elif state == STATE_COOLDOWN:
        sess['cooldown'] -= 1
        if sess['cooldown'] <= 0:
            sess['last_pred']  = ''
            sess['last_conf']  = 0.0
            sess['last_preds'] = None
            sess['all_frames'] = []
            sess['hand_flags'] = []
            sess['state']      = STATE_IDLE
            reason = 'Cooldown selesai — siap gesture berikutnya'
        else:
            reason = f'Cooldown: {sess["cooldown"]} frame tersisa'

    top5 = []
    if sess['last_preds']:
        pa  = np.array(sess['last_preds'])
        idx = np.argsort(pa)[::-1][:5]
        top5 = [{'label': _class_names[i], 'conf': round(float(pa[i]), 4)}
                for i in idx]

    hand_active = sum(sess['hand_flags']) if sess['hand_flags'] else 0
    return {
        'state':       sess['state'],
        'buf':         len(sess['all_frames']),
        'target':      MAX_BUFFER_FRAMES,
        'hand_active': hand_active,
        'no_hand_cnt': sess['no_hand_cnt'],
        'lh':          lh_ok,
        'rh':          rh_ok,
        'pose':        pose_ok,
        'pred':        sess['last_pred'],
        'conf':        round(sess['last_conf'], 4),
        'top5':        top5,
        'reason':      reason,
        'lms':         _serialize_landmarks(results),
        'fw':          frame.shape[1],
        'fh':          frame.shape[0],
    }


# =============================================================================
# TTS (TEXT-TO-SPEECH)
# =============================================================================

def _tts_cache_path(word: str) -> str:
    h = hashlib.md5(word.encode()).hexdigest()
    return os.path.join(TTS_CACHE, f"{h}.mp3")


async def _ensure_tts(word: str):
    """Pastikan file MP3 untuk kata tersedia di cache. None bila gagal."""
    path = _tts_cache_path(word)
    if os.path.exists(path) and os.path.getsize(path) > 0:
        return path
    try:
        import edge_tts
        comm = edge_tts.Communicate(text=word, voice=TTS_VOICE)
        await comm.save(path)
        return path if os.path.exists(path) and os.path.getsize(path) > 0 else None
    except Exception as e:
        print(f"[TTS Error] {word}: {e}")
        return None


# =============================================================================
# FASTAPI
# =============================================================================

@asynccontextmanager
async def lifespan(app: FastAPI):
    """Muat model/scaler/label sekali saat startup."""
    global _video_manifest
    loop = asyncio.get_event_loop()
    await loop.run_in_executor(_executor, _load_artifacts)
    _video_manifest = _load_video_manifest()
    print(f"[OK] Manifest : {len(_video_manifest)} kelas, "
          f"{sum(len(v) for v in _video_manifest.values())} video")
    print(f"[OK] Video    : {VIDEO_DIR}")
    print(f"[OK] TTS cache: {TTS_CACHE}")
    print(f"[OK] Segmentasi aktif: {SEGMENTASI_AKTIF}")
    yield
    _executor.shutdown(wait=False)


app = FastAPI(
    title="BISINDO Recognition",
    version="1.0-publik",
    description="Pengenalan Bahasa Isyarat Indonesia (BISINDO) 40 kosakata",
    lifespan=lifespan
)

app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")
templates = Jinja2Templates(directory=TEMPLATES_DIR)


# ─── Halaman ──────────────────────────────────────────────────────────────────

@app.get("/", response_class=HTMLResponse)
async def index(request: Request):
    """Beranda: kamera webcam, hasil prediksi, TTS, visualisasi landmark."""
    return templates.TemplateResponse(request, "index.html", context={
        "class_names": _class_names or [],
        "num_classes": len(_class_names) if _class_names else 0,
        "threshold":   PREDICTION_THRESHOLD,
    })


@app.get("/panduan-gerakan", response_class=HTMLResponse)
async def panduan_gerakan(request: Request):
    """Panduan gerakan: daftar 40 kosakata dan video contoh."""
    return templates.TemplateResponse(request, "panduan.html", context={
        "class_names": _class_names or [],
        "num_classes": len(_class_names) if _class_names else 0,
    })


# ─── Data video contoh ────────────────────────────────────────────────────────

def _load_video_manifest() -> dict:
    if not os.path.exists(VIDEO_MANIFEST_PATH):
        return {}
    with open(VIDEO_MANIFEST_PATH, encoding='utf-8') as f:
        return json.load(f)


@app.get("/api/video-manifest")
async def get_video_manifest():
    return JSONResponse(_video_manifest)


@app.get("/api/video/{class_name:path}/{filename:path}")
async def serve_video(class_name: str, filename: str):
    """Sajikan video contoh. Nama kelas dan berkas harus ada di manifest."""
    if class_name not in _video_manifest:
        raise HTTPException(status_code=404, detail="Kelas tidak ditemukan")

    safe_filename = os.path.basename(filename)
    if safe_filename not in _video_manifest[class_name]:
        raise HTTPException(status_code=404, detail="File tidak ditemukan")

    video_path = os.path.join(VIDEO_DIR, class_name, safe_filename)
    if not os.path.isfile(video_path):
        raise HTTPException(status_code=404, detail="File video tidak tersedia")

    return FileResponse(
        video_path,
        media_type="video/mp4",
        headers={"Accept-Ranges": "bytes", "Cache-Control": "public, max-age=3600"}
    )


# ─── Health check dan daftar kelas ────────────────────────────────────────────

@app.get("/health")
async def health():
    """Health check untuk hosting. Cepat dan tanpa akses disk."""
    ok = all(x is not None for x in [_model, _scaler, _class_names])
    return JSONResponse({
        "status":    "ok" if ok else "loading",
        "classes":   len(_class_names) if _class_names else 0,
        "threshold": PREDICTION_THRESHOLD,
        "sessions":  _active_ws,
        "max_sessions": MAX_SESSIONS,
        "segmentation": SEGMENTASI_AKTIF,
    })


@app.get("/classes")
async def get_classes():
    return JSONResponse({
        "classes": _class_names or [],
        "count":   len(_class_names or [])
    })


@app.get("/api/model-info")
async def model_info(request: Request):
    """Ringkasan artefak model. Nonaktif kecuali BISINDO_INFO_TOKEN diisi."""
    if not INFO_TOKEN:
        raise HTTPException(status_code=404, detail="Not Found")
    token = request.headers.get('x-info-token') or request.query_params.get('token')
    if token != INFO_TOKEN:
        raise HTTPException(status_code=403, detail="Token tidak valid")
    return JSONResponse({
        "input_shape":      list(_model.input_shape) if _model is not None else None,
        "n_fitur":          int(_scaler.n_features_in_) if _scaler is not None else None,
        "sequence_length":  SEQUENCE_LENGTH,
        "classes":          len(_class_names or []),
        "threshold":        PREDICTION_THRESHOLD,
        "segmentasi_aktif": SEGMENTASI_AKTIF,
        "face_viz":         FACE_VIZ,
        "model_bytes":      os.path.getsize(MODEL_PATH) if os.path.isfile(MODEL_PATH) else None,
    })


# ─── TTS Endpoint ─────────────────────────────────────────────────────────────

@app.get("/tts/{word:path}")
async def tts_endpoint(word: str):
    """Audio TTS. Hanya untuk nama kelas yang dikenal (mencegah penyalahgunaan)."""
    if not word or len(word) > 60:
        raise HTTPException(status_code=400, detail="Kata tidak valid")
    if _class_names and word not in _class_names:
        raise HTTPException(status_code=404, detail="Kata tidak ada di daftar kosakata")
    path = await _ensure_tts(word)
    if path:
        return FileResponse(
            path,
            media_type="audio/mpeg",
            headers={"Cache-Control": "public, max-age=86400"}
        )
    raise HTTPException(status_code=503, detail="TTS tidak tersedia saat ini")


# ─── WebSocket ────────────────────────────────────────────────────────────────

@app.websocket("/ws")
async def websocket_endpoint(websocket: WebSocket):
    """Streaming frame dari browser.

    Setiap koneksi punya instance MediaPipe Holistic dan state session sendiri.
    Model dipakai bersama dan hanya dibaca (read-only), tidak dimuat ulang.
    """
    global _active_ws

    await websocket.accept()

    if _active_ws >= MAX_SESSIONS:
        await websocket.send_text(json.dumps({
            "type": "error",
            "message": "Server sedang melayani jumlah maksimum pengguna. Coba lagi sebentar.",
        }))
        await websocket.close()
        return

    holistic = mp_holistic_mod.Holistic(
        static_image_mode=False,
        model_complexity=1,
        min_detection_confidence=0.5,
        min_tracking_confidence=0.5,
        enable_segmentation=False,
        refine_face_landmarks=FACE_VIZ,
    )
    sess = _make_session(holistic)
    loop = asyncio.get_event_loop()
    _active_ws += 1

    try:
        await websocket.send_text(json.dumps({
            "type":    "status",
            "message": f"Terhubung. Model: {len(_class_names or [])} kelas. Siap memproses.",
        }))

        while True:
            raw = await websocket.receive_text()

            # Batas ukuran pesan: satu frame base64 tidak boleh melebihi batas.
            if len(raw) > MAX_B64_CHARS:
                await websocket.send_text(json.dumps({
                    "type": "error",
                    "message": "Frame terlalu besar. Kurangi resolusi kamera.",
                }))
                continue

            try:
                msg = json.loads(raw)
            except json.JSONDecodeError:
                await websocket.send_text(json.dumps(
                    {"type": "error", "message": "Format pesan tidak valid — harus JSON"}
                ))
                continue

            mtype = msg.get("type", "")

            if mtype == "frame":
                b64 = msg.get("data", "")
                if not b64:
                    continue
                if "," in b64:
                    b64 = b64.split(",", 1)[1]
                try:
                    frame_bytes = base64.b64decode(b64)
                except Exception:
                    await websocket.send_text(json.dumps(
                        {"type": "error", "message": "Gagal mendekode base64"}
                    ))
                    continue

                if len(frame_bytes) > MAX_FRAME_KB * 1024:
                    await websocket.send_text(json.dumps({
                        "type": "error",
                        "message": "Frame terlalu besar. Kurangi resolusi kamera.",
                    }))
                    continue

                try:
                    result = await loop.run_in_executor(
                        _executor, _process_frame, frame_bytes, sess
                    )
                except Exception as e:
                    print(f"[Frame Error] {type(e).__name__}: {e}")
                    _reset_session(sess)
                    await websocket.send_text(json.dumps({
                        "type":    "error",
                        "message": "Gagal memproses frame. Sesi direset.",
                    }))
                    continue

                if result.get("error"):
                    await websocket.send_text(json.dumps({
                        "type":    "error",
                        "message": result["error"],
                    }))
                    continue

                result["type"] = "result"
                await websocket.send_text(json.dumps(result))

            elif mtype == "reset":
                _reset_session(sess)
                await websocket.send_text(json.dumps({"type": "reset_ok"}))

            elif mtype == "ping":
                await websocket.send_text(json.dumps({"type": "pong"}))

            else:
                await websocket.send_text(json.dumps(
                    {"type": "error", "message": "Tipe pesan tidak dikenal"}
                ))

    except WebSocketDisconnect:
        pass
    except Exception as e:
        print(f"[WS Error] {type(e).__name__}: {e}")
    finally:
        _active_ws -= 1
        try:
            holistic.close()
        except Exception:
            pass


# =============================================================================
# ENTRY POINT
# =============================================================================


if __name__ == "__main__":
    import uvicorn
    host = os.environ.get('HOST', '0.0.0.0')
    port = int(os.environ.get('PORT', '8000'))
    print("=" * 60)
    print("  BISINDO — MODE PUBLIK (96 fitur)")
    print(f"  Model   : {MODEL_PATH}")
    print(f"  Scaler  : {SCALER_PATH}")
    print(f"  Website : {TEMPLATES_DIR}")
    print(f"  Listen  : http://{host}:{port}")
    print("=" * 60)
    uvicorn.run(app, host=host, port=port, reload=False, workers=1)
