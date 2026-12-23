# BISINDO Recognition — Paket Deployment

Paket mandiri untuk menjalankan website pengenalan Bahasa Isyarat Indonesia
(BISINDO) secara publik: webcam di browser, prediksi 40 kosakata, keluaran
suara TTS, dan halaman panduan dengan video contoh.

- Backend: FastAPI + WebSocket
- Model: LSTM 96 fitur, input `(None, 30, 96)`, 40 kelas
- Segmentasi gerakan: **nonaktif** (`BISINDO_SEGMENTASI=0`)
- Visualisasi titik wajah: aktif, hanya untuk tampilan (bukan fitur klasifikasi)

---

## 1. Isi paket

```
BISINDO_DEPLOY/
├── app.py                     backend FastAPI (mode publik)
├── requirements.txt           dependensi Python (Linux, Python 3.11)
├── Dockerfile                 image Docker untuk Render
├── render.yaml                blueprint Render
├── .dockerignore / .gitignore
├── models/
│   ├── model.h5               model final 96 fitur (2.1 MB)
│   ├── scaler.pkl             StandardScaler 96 fitur (42.000 sampel)
│   └── class_names.pkl        40 nama kelas
├── website/
│   ├── templates/
│   │   ├── index.html         beranda: kamera, hasil, TTS
│   │   └── panduan.html       panduan 40 kosakata + video
│   └── static/
│       ├── css/style.css, panduan.css
│       ├── js/app.js, panduan.js
│       └── data/video_manifest.json
└── media/video_contoh/<kelas>/*.mp4   1 video contoh per kelas (40 berkas)
```

Total ukuran paket: **± 22 MB**.

Yang **tidak** disertakan: dataset 2.000 video (918 MB), `data/fitur_baru`,
`.venv`, model eksperimen 122 fitur, log dan NPY diagnostik, berkas `.env`,
serta seluruh endpoint dan panel pengujian internal.

---

## 2. Menjalankan lokal

```bash
python -m venv .venv
source .venv/bin/activate          # Windows: .venv\Scripts\activate
pip install --no-deps mediapipe==0.10.21
pip install -r requirements.txt

PORT=8000 BISINDO_SEGMENTASI=0 python app.py
```

Buka `http://127.0.0.1:8000`.

Catatan: `mediapipe` dipasang dengan `--no-deps` karena metadata paketnya
menarik `jax`, `jaxlib`, `sentencepiece`, dan `sounddevice` yang tidak dipakai
aplikasi ini (menambah ± 300 MB). Dependensi yang benar-benar dibutuhkan sudah
ada di `requirements.txt`.

---

## 3. Menjalankan dengan Docker

```bash
docker build -t bisindo .
docker run --rm -p 8000:8000 -e PORT=8000 -e BISINDO_SEGMENTASI=0 bisindo
```

---

## 4. Deploy ke Render

1. Buat repository GitHub berisi **isi folder ini** (bukan seluruh proyek).
2. Di dashboard Render: **New > Blueprint**, hubungkan repository.
   Render membaca `render.yaml`.
   Alternatif: **New > Web Service**, runtime **Docker**, Dockerfile `./Dockerfile`.
3. Isi environment variable yang perlu (lihat tabel di bawah).
4. Health check path: `/health`.
5. Setelah deploy selesai, Render memberi URL publik `https://<nama>.onrender.com`.

Berkas `render.yaml` menggunakan paket **Starter (2 GB RAM)**, bukan Free.
Alasannya ada di bagian 8 (pengukuran RAM).

---

## 4b. Keputusan deployment yang berlaku

| Butir | Keputusan |
|---|---|
| Paket Render | **Starter, 2 GB RAM** |
| Region | `singapore` |
| Runtime | Docker (`dockerfilePath: ./Dockerfile`) |
| Health check | `/health` |
| Segmentasi gerakan | **nonaktif** (`BISINDO_SEGMENTASI=0`) |
| Sesi webcam bersamaan | `2` — **sementara**, menunggu uji kapasitas di Render |
| Cakupan halaman | beranda (webcam realtime) + panduan gerakan |
| Halaman yang TIDAK ditampilkan | `/evaluasi`, `/analisis`, seluruh `/uji/*` |
| Auto deploy | aktif (setiap push ke `main`) |

### Identitas artefak (JANGAN diganti)

| Berkas | SHA256 |
|---|---|
| `models/model.h5` | `290233ec1de27d91cb8a1c0851214f2c…` |
| `models/scaler.pkl` | `f942511ad59563ed2ac2406e95d64f52…` |
| `models/class_names.pkl` | `83f5721254e1faf6b7ce25bc71c1f8eb…` |

Model ini adalah **Model A** (LSTM 171.368 parameter, akurasi test dataset
99,75%), sama persis dengan `eksperimen_fitur_wajah/hasil/model_A` pada proyek
lokal. Bukan model `model/bisindo_model.h5` yang dipakai `app.py` lama.

---

## 5. Environment variable

| Nama | Bawaan | Keterangan |
|---|---|---|
| `PORT` | 8000 | Port HTTP. Render mengisi otomatis. |
| `BISINDO_SEGMENTASI` | `0` di image | `0` mematikan segmentasi gerakan. |
| `BISINDO_THRESHOLD` | `0.80` | Ambang confidence agar prediksi ditampilkan. |
| `BISINDO_FACE_VIZ` | `1` | `0` mematikan landmark wajah. |
| `BISINDO_MAX_SESSIONS` | `4` (`2` di render.yaml) | Batas koneksi webcam bersamaan. |
| `BISINDO_MAX_FRAME_KB` | `700` | Batas ukuran satu frame setelah decode. |
| `TTS_CACHE_DIR` | `<tmp>/bisindo_tts` | Folder cache MP3 TTS. |
| `MODEL_DIR` | `./models` | Folder model, scaler, class names. |
| `VIDEO_DIR` | `./media/video_contoh` | Folder video contoh. |
| `BISINDO_INFO_TOKEN` | kosong | Bila diisi, `/api/model-info` terbuka dengan token. |

---

## 6. Endpoint

| Metode | Path | Keterangan |
|---|---|---|
| GET | `/` | Beranda: kamera, hasil, TTS |
| GET | `/panduan-gerakan` | Panduan 40 kosakata |
| GET | `/api/video-manifest` | Daftar kelas dan video contoh |
| GET | `/api/video/{kelas}/{file}` | Video contoh (divalidasi manifest) |
| GET | `/classes` | Daftar 40 kelas |
| GET | `/tts/{kata}` | Audio TTS (hanya nama kelas yang dikenal) |
| GET | `/health` | Health check untuk hosting |
| GET | `/api/model-info` | Ringkasan model, hanya dengan token |
| WS | `/ws` | Streaming frame kamera |

Endpoint penelitian (`/uji/*`, `/api/webcam-test-results`,
`/api/webcam-test-history`, `/api/evaluation-audit`, `/evaluasi`, `/analisis`)
tidak ada di paket ini.

---

## 7. Privasi

- Kamera hanya aktif setelah pengunjung menekan **Mulai Kamera**.
- Frame dikirim ke server, diubah menjadi titik tangan/wajah/bahu, lalu
  diprediksi. Frame **tidak disimpan** dan tidak ditulis ke disk.
- Tidak ada penyimpanan sekuens, NPY, atau hasil pengujian.
- Pemberitahuan ini juga tampil di halaman beranda.

---

## 8. Batas yang perlu diketahui

- RAM proses diukur **± 466 MB saat diam** dan **± 660 MB** saat 4 klien
  mengirim frame. Karena paket Free hanya 512 MB, deployment memakai paket
  **Starter (2 GB)**. Batas sesi dipertahankan **`BISINDO_MAX_SESSIONS=2`**
  sampai kapasitas server Render benar-benar diuji; angka 2 sudah terbukti
  aman, sedangkan 4 belum diuji di lingkungan Render. Setelah uji kapasitas,
  nilai ini dapat dinaikkan. Lihat `deployment_audit.md`.
- TTS memakai layanan Microsoft Edge TTS, sehingga server butuh akses
  internet keluar. Bila gagal, endpoint mengembalikan 503.
- Cache TTS ada di disk sementara container dan hilang saat restart.
- Hanya 1 video contoh per kosakata (bukan 50) agar ukuran paket kecil.
