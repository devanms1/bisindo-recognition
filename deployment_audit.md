# Audit Deployment — BISINDO Recognition (Render)

Tanggal: 2026-12-15
Lokasi paket: `E:\BISINDO\BISINDO_DEPLOY`
Lingkungan uji lokal: Windows 11, Python 3.11.9, Chrome headless (kamera palsu)

Ringkasan: paket deployment mandiri sudah dibuat dan diuji berjalan sendiri dari
foldernya. Route utama, WebSocket, TTS, halaman panduan, dan kamera di browser
lulus uji. Ada empat masalah yang belum terselesaikan dan dijelaskan di bagian 8,
terutama RAM (466–660 MB) yang melebihi paket Render gratis (512 MB) dan image
Docker yang belum bisa dibangun di mesin ini.

---

## 1. Audit source code (Tahap 1)

Berkas yang diaudit: `aplikasi/backend/app_uji_model_a.py`,
`aplikasi/website_model_a/templates/*`, `aplikasi/website_model_a/static/**`,
`aplikasi/website_model_a/static/data/video_manifest.json`, `data/video_asli/**`.

| Bagian | Temuan |
|---|---|
| Import backend | `os, json, time, base64, asyncio, hashlib, numpy, cv2, fastapi, starlette, jinja2, mediapipe, tensorflow, keras, pickle (sklearn), edge_tts` |
| Pemanggilan model | `tf.keras.models.load_model(MODEL_PATH)` + `pickle.load(scaler)` + `pickle.load(class_names)` di lifespan (sekali saat startup) |
| Pipeline | MediaPipe Holistic `model_complexity=1`, 6 pose + 42 tangan kiri + 42 tangan kanan = 96 fitur/frame, sekuens 30 frame, scaler, LSTM 40 kelas |
| WebSocket | `/ws`, state machine per koneksi (`_make_session`), instance MediaPipe Holistic dibuat per koneksi |
| TTS | `edge-tts` voice `id-ID-ArdiNeural`, cache MP3 per kata (MD5) |
| Video panduan | `RAW_VIDEO_DIR = BASE_DIR/../../data/video_asli`, manifest di `static/data/video_manifest.json` |
| Endpoint penelitian | `/uji/model-info`, `/uji/diagnostics`, `/uji/save-sequence`, `/api/webcam-test-results`, `/api/webcam-test-history`, `/api/evaluation-audit`, halaman `/evaluasi` dan `/analisis` |
| Path absolut Windows | Tidak ada literal `E:\...` di kode, tetapi semua path dihitung relatif terhadap `E:\BISINDO\aplikasi\backend` dengan `..`, sehingga paket tidak bisa berdiri sendiri |
| Penulisan disk | NPY + JSONL di `uji_sequences/`, JSON hasil uji di `static/data/webcam_test_history/`, cache TTS di `website_model_a/tts_cache/` |

Perbaikan yang dilakukan pada salinan deploy:

1. Semua path sekarang relatif terhadap folder `app.py`, dengan override
   environment (`MODEL_DIR`, `VIDEO_DIR`, `TTS_CACHE_DIR`).
2. Endpoint penelitian dan seluruh penulisan NPY/JSONL/hasil uji dihapus.
3. `/api/model-info` hanya terbuka bila `BISINDO_INFO_TOKEN` diisi.
4. Cache TTS dipindah ke folder sementara sistem.

Berkas yang **tidak** disalin: dataset 2.000 video (918 MB), `data/fitur_baru`,
`.venv`, model eksperimen 122 fitur, `app.py` produksi, `__pycache__`, berkas
`.bak_*`, log, dan NPY diagnostik.

---

## 2. Isi paket (Tahap 2)

| Bagian | Jumlah | Ukuran |
|---|---|---|
| `app.py` | 1 | 36 KB |
| `models/` (model.h5, scaler.pkl, class_names.pkl) | 3 | 2.1 MB |
| `website/templates/` | 2 | 16 KB |
| `website/static/` (css, js, manifest) | 6 | 84 KB |
| `media/video_contoh/` | 40 | 19.5 MB |
| Konfigurasi (Dockerfile, requirements, render.yaml, README, ignore) | 6 | 12 KB |
| **Total** | **58 berkas** | **± 22 MB** |

Integritas artefak (SHA-256 dibandingkan dengan sumber di
`eksperimen_fitur_wajah/hasil/model_A/`):

| Berkas | Hasil |
|---|---|
| `model.h5` | SAMA (`290233ec1de27d91…`), 2.107.568 byte |
| `scaler.pkl` | SAMA (`f942511ad59563ed…`), 2.728 byte, 96 fitur, 42.000 sampel |
| `class_names.pkl` | SAMA (`83f5721254e1faf6…`), 40 kelas, `Apa` … `Tinggi` |

Pemeriksaan model saat startup (tercatat di log) juga memverifikasi
`input_shape (None, 30, 96)`, scaler 96 fitur, dan 40 kelas; aplikasi gagal
cepat bila salah satu tidak cocok.

### Video contoh

Dataset asli 2.000 video (918 MB) tidak disalin. Yang disalin 1 video per kelas
(40 berkas, 19.5 MB) dan manifest deploy ditulis ulang agar hanya memuat berkas
itu. Halaman Panduan menampilkan "Contoh 1 dari 1".

Catatan: dari 40 video contoh itu, 13 video menunjukkan tangan terdeteksi pada
frame ke-10 (sisanya gerakan muncul di bagian lain video). Ini hanya soal
pemilihan contoh, tidak memengaruhi model.

---

## 3. Dependensi (Tahap 2 — bukan tebakan)

Versi lokal dibaca dari `.venv` (`pip list`), lalu ketersediaan wheel Linux
dicek langsung ke PyPI (`/pypi/<paket>/<versi>/json`).

| Paket | Lokal (Windows) | Deploy (Linux) | Wheel Linux cp311 | Catatan |
|---|---|---|---|---|
| tensorflow | 2.15.0 | `tensorflow-cpu==2.15.0` | ✔ manylinux_2_17_x86_64 | versi CPU agar tidak menarik paket CUDA |
| keras | 2.15.0 | 2.15.0 | pure python | harus sama dengan TF |
| numpy | 1.26.4 | 1.26.4 | ✔ | wajib < 2 untuk TF 2.15 dan mediapipe |
| mediapipe | 0.10.14 | **0.10.21** | ✔ manylinux_2_28_x86_64 | 0.10.14 sudah tidak ada di PyPI |
| opencv-python | 5.0.0.93 | `opencv-contrib-python==4.10.0.84` | ✔ cp37-abi3 manylinux | contrib dibutuhkan mediapipe; 4.10 lebih teruji |
| scikit-learn | 1.9.1 | 1.9.1 | ✔ manylinux_2_27 | dipakai membuka `scaler.pkl` |
| fastapi | 0.163.1 | 0.163.1 | pure python | |
| uvicorn | 0.54.0 | `uvicorn[standard]==0.54.0` | pure python | |
| jinja2 | 3.1.6 | 3.1.6 | pure python | |
| edge-tts | 7.3.1 | 7.3.1 | pure python | |
| protobuf | 4.25.9 | 4.25.9 | ✔ / pure python | mediapipe minta `<5,>=4.25.3` |
| h5py | 3.16.0 | 3.16.0 | ✔ | |
| matplotlib | (tidak ada) | 3.9.2 | ✔ | dibutuhkan `mediapipe.solutions` |
| absl-py / attrs / flatbuffers | (tidak ada) | 2.1.0 / 24.2.0 / 24.3.25 | pure python | dependensi mediapipe |

### MediaPipe 0.10.14 tidak bisa dipakai

`https://pypi.org/pypi/mediapipe/0.10.14/json` mengembalikan **404**. Versi
0.10.x yang masih ada: 0.10.15, 0.10.18, 0.10.20, 0.10.21, lalu 0.10.30+.
Versi 0.10.30 ke atas menghapus API `mp.solutions`, sehingga yang dipilih
0.10.21 (API dan wheel cp311 tersedia).

**Uji paritas fitur** (dijalankan, bukan asumsi): 12 frame dari
`BISINDO_Apa_001.mp4` diproses dengan pipeline 96 fitur memakai mediapipe
0.10.14 (venv lokal) dan 0.10.21 (venv uji):

| Ukuran | Hasil |
|---|---|
| Bentuk vektor | (12, 96) pada keduanya |
| Selisih maksimum | **0.0** |
| `np.array_equal` | **True** |

Artinya fitur yang masuk ke model identik pada sampel ini. Uji ini memakai
Windows, bukan Linux, dan hanya 12 frame.

`mediapipe` dipasang dengan `--no-deps` di Dockerfile. Alasan: metadata
0.10.21 menarik `jax`, `jaxlib`, `sentencepiece`, dan `sounddevice` (± 300 MB)
yang tidak dipakai. Setelah `--no-deps`, `import mp.solutions.holistic` diuji
langsung pada venv bersih: gagal karena `matplotlib` belum ada, lalu berhasil
setelah `matplotlib` ditambahkan (tanpa `jax`, `sentencepiece`, `sounddevice`).

---

## 4. Konfigurasi server (Tahap 3)

| Syarat | Status | Bukti |
|---|---|---|
| Host `0.0.0.0` | ✔ | `app.py` `host = os.environ.get('HOST', '0.0.0.0')`; Dockerfile `--host 0.0.0.0` |
| Port dari env `PORT` | ✔ | `port = int(os.environ.get('PORT', '8000'))`; CMD `--port ${PORT:-8000}` |
| Health check `/health` | ✔ | `{"status":"ok","classes":40,...}` |
| WebSocket berfungsi | ✔ | uji WS: status, ping/pong, 38 frame, COOLDOWN |
| Model dimuat sekali | ✔ | `_load_artifacts()` hanya di lifespan; prediksi memakai objek global |
| State per koneksi | ✔ | `_make_session()` per koneksi + `Holistic` per koneksi |
| Prediksi tidak tercampur | ✔ | uji 2 koneksi bersamaan: buffer terpisah |
| `BISINDO_SEGMENTASI=0` | ✔ | `/health` → `"segmentation": false`; `/api/model-info` → `false` |
| Satu worker | ✔ | `--workers 1` di Dockerfile, `workers=1` di `uvicorn.run` |
| WebSocket lewat HTTPS | ✔ (diperbaiki) | `WS_URL` kini `wss:` bila `location.protocol === 'https:'` |

---

## 5. Mode publik (Tahap 4)

Dipertahankan: beranda, kamera webcam, hasil prediksi, TTS, panduan 40
kosakata, visualisasi titik wajah (pose + tangan + wajah).

Dihapus dari halaman publik:

| Elemen | Status |
|---|---|
| Panel Pengujian 40 Kosakata (Catat Hasil, Ekspor CSV, Simpan ke Server, Reset) | dihapus dari `index.html` dan `app.js` |
| Kotak diagnostik uji + tombol "Simpan sekuens (30×96)" | dihapus |
| Chip "MODE UJI MODEL A" | dihapus |
| Status/progres pengujian + Ekspor CSV di halaman Panduan | dihapus |
| Tombol "Uji Gerakan Ini" (set kata target) | diganti "Buka Kamera" (kembali ke beranda) |

Endpoint yang dinonaktifkan (semua diuji, hasil **404**): `/evaluasi`,
`/analisis`, `/uji/model-info`, `/uji/diagnostics`, `POST /uji/save-sequence`,
`POST /api/webcam-test-results`, `/api/webcam-test-history`,
`/api/evaluation-audit`, `/api/model-info` (tanpa token).

Penyimpanan: tidak ada frame, sekuens, NPY, atau hasil uji yang ditulis ke disk.
Satu-satunya penulisan adalah cache MP3 TTS di folder sementara.

Pemberitahuan privasi ditambahkan di beranda (kotak biru di bawah tombol kamera)
dan satu baris di footer. Isinya: kamera hanya aktif setelah tombol ditekan,
gambar dikirim ke server untuk diproses menjadi titik tangan/wajah/bahu, gambar
tidak disimpan.

---

## 6. Keamanan dan kinerja (Tahap 5)

| Pemeriksaan | Hasil |
|---|---|
| Isolasi sesi | 2 koneksi bersamaan mengirim frame masing-masing: buffer/state terpisah (`a_buf = b_buf = 8`, keduanya COLLECTING, tidak saling mengubah) |
| Batas ukuran frame | pesan > `BISINDO_MAX_FRAME_KB` ditolak: `{"type":"error","message":"Frame terlalu besar..."}`; batas juga dipasang di uvicorn (`--ws-max-size` 8 MB) |
| Koneksi terputus | klien ditutup mendadak; klien lain tetap dilayani (`pong`), `/health` kembali `sessions: 0` |
| Kebocoran penghitung sesi | **ditemukan dan diperbaiki**: `_active_ws += 1` sebelumnya di luar `try`, sehingga klien yang putus saat pesan sambutan membuat slot sesi hilang. Setelah perbaikan, `/health` kembali `sessions: 0` |
| Batas sesi | 4 koneksi aktif → koneksi ke-5 menerima pesan error lalu ditutup server |
| Error prediksi | `try/except` mengosongkan hasil, mengirim alasan, sesi lanjut (cooldown) |
| Error frame rusak/JSON salah | balasan `{"type":"error"}` tanpa memutus koneksi |
| TTS | `/tts/Tinggi` → 200 `audio/mpeg` 11.232 byte (1,18 s pembuatan, 0,003 s dari cache); kata di luar daftar → 404 |
| RAM | **466 MB** diam (proses baru, setelah 4 klien), **660 MB** puncak saat 4 klien mengirim frame |
| CPU | 1 klien: **45,8 ms/frame**; 4 klien paralel: median **66,0 ms**, p90 **79,7 ms**, max **354,9 ms** |
| Klien bersamaan | 4 klien × 20 frame selesai dalam 2,0 s (60 frame berhasil; 1 klien sebelumnya gagal karena bug penghitung yang kini sudah diperbaiki) |

**Kapasitas simultan belum diuji lebih dari 4 klien.** Angka di atas berasal
dari satu mesin Windows dengan CPU desktop, bukan dari Render. Jangan pakai
angka ini sebagai jaminan kapasitas produksi.

---

## 7. Validasi paket (Tahap 7)

Semua uji dijalankan dari folder `BISINDO_DEPLOY` (`python app.py`, `PORT=8020`).

| Uji | Hasil |
|---|---|
| Aplikasi jalan dari folder paket | ✔ `/health` siap ~10 s setelah start, model+scaler+label termuat |
| `GET /` | 200, 7.286 byte |
| `GET /panduan-gerakan` | 200, 5.094 byte |
| `GET /health` | 200 `{"status":"ok","classes":40,"threshold":0.8,"sessions":0,"max_sessions":4,"segmentation":false}` |
| `GET /classes` | 200, 40 kelas |
| `GET /api/video-manifest` | 200, 40 kelas × 1 video |
| `GET /api/video/Apa/BISINDO_Apa_001.mp4` | 200 `video/mp4` 465.655 byte; kelas salah 404; berkas di luar manifest 404 |
| Aset statis (`style.css`, `app.js`, `panduan.js`) | 200 |
| WebSocket `/ws` | status awal, ping→pong, 30 frame bertangan + 10 frame kosong → COLLECTING → COOLDOWN, prediksi teratas **Tinggi 76,5%** (sesuai kelas video) |
| Endpoint TTS | ✔ 200 MP3, cache bekerja, kata asing 404 |
| Kamera di browser | ✔ Chrome headless + kamera palsu 1280×720, `Kamera aktif`, WebSocket `Terhubung`, 0 error JS |
| Pipeline penuh di browser | frame video asli dikirim lewat WebSocket halaman → top-5 tampil: Tinggi 76,5% / Pendek 14,4% / Duduk 8,6% / Minum 0,2% / Belajar 0,1% |
| Halaman Panduan | 40 item daftar, video `Apa` termuat (`readyState 4`, durasi 2,24 s), tanpa panel status/progres |
| Tampilan ponsel 390 px | overflow horizontal 0 px pada beranda dan panduan; pemberitahuan privasi tampil (tinggi 150 px) |
| Path `E:\BISINDO` tersisa | tidak ada (grep pada semua berkas teks paket) |
| Model dan scaler | hash identik dengan sumber; input `(None,30,96)`, 96 fitur, 40 kelas |
| Ukuran paket | 22 MB, 58 berkas |

### Uji jalur tampilan hasil + TTS

Pada konfigurasi final (ambang 0,80) prediksi contoh hanya 0,765 sehingga kata
tidak ditampilkan — sesuai perilaku model, bukan bug. Untuk memastikan jalur
tampilan dan TTS bekerja, satu instance uji dijalankan dengan
`BISINDO_THRESHOLD=0.5` (port 8021, log `tmp/deploy_uji_tts.log`), lalu diuji di
browser:

- `predWord` = **Tinggi**, confidence **76,5 %**
- riwayat bertambah 1 baris (`Tinggi | 76,5% | 07.52.52`)
- elemen audio meminta `/tts/Tinggi?t=…`

Instance uji itu sudah dimatikan. Konfigurasi yang dikirim tetap 0,80.

Tangkapan layar: `laporan_diagnosis/deploy_shots/`
(`deploy_beranda_1366.png`, `deploy_panduan_1366.png`, `deploy_beranda_390.png`,
`deploy_panduan_390.png`). Keempatnya diperiksa secara visual: tata letak rapi,
tidak ada panel pengujian, pemberitahuan privasi terbaca.

---

## 8. Masalah yang belum terselesaikan

1. **RAM melebihi paket Render gratis.** Terukur 466 MB diam dan 660 MB saat
   4 klien di Windows. Render gratis hanya 512 MB, jadi kemungkinan besar
   container akan dimatikan karena kehabisan memori. Pilihan: turunkan
   `BISINDO_MAX_SESSIONS=1` dan tetap berisiko, atau pakai paket berbayar
   (Starter, 2 GB). **Saya tidak mengaktifkan paket berbayar.**
2. **Image Docker belum pernah dibangun atau dijalankan.** Docker dan WSL tidak
   tersedia di mesin ini. Kompatibilitas paket diverifikasi lewat ketersediaan
   wheel Linux di PyPI dan uji paritas mediapipe di Windows, bukan dengan
   menjalankan Linux. Kemungkinan masalah pertama saat build Render:
   `tensorflow-cpu==2.15.0` butuh `libgomp1` (sudah dipasang), OpenCV butuh
   `libgl1` + `libglib2.0-0` (sudah dipasang).
3. **mediapipe diganti 0.10.21** karena 0.10.14 tidak ada di PyPI. Fitur identik
   pada 12 frame uji, tetapi belum diuji pada seluruh dataset; ada risiko kecil
   landmark berbeda pada video lain sehingga confidence berubah.
4. **Ambang 0,80 sulit dicapai pada video contoh.** Video contoh memberi
   confidence 0,765. Pengguna umum bisa melihat "belum ada prediksi" meskipun
   gerakan benar. Ambang tidak diubah karena itu konfigurasi final; perlu
   keputusan pemilik proyek.
5. **Hanya 1 video contoh per kelas** (bukan 50) untuk menjaga ukuran paket.
6. **TTS bergantung pada layanan Microsoft** (edge-tts). Bila Render memblokir
   koneksi keluar atau layanan berubah, `/tts/{kata}` mengembalikan 503. Cache
   hanya di disk sementara, jadi audio dibuat ulang setelah restart.
7. **Cache dan log**: Render memakai disk sementara; cache TTS hilang setiap
   restart/deploy.
8. **Uji beban terbatas 4 klien** pada satu mesin lokal, bukan pengujian
   jaringan nyata. Kapasitas pengguna simultan di Render belum diketahui.
9. `ERR_CACHE_READ_FAILURE` muncul dua kali pada log konsol Chrome headless di
   beberapa sesi uji. Ini artefak profil browser uji (berkas cache terkunci),
   bukan error aplikasi: aset tetap termuat (`app.js` aktif) dan uji tanpa
   artefak ini berjalan bersih.
10. Tidak ada autentikasi apa pun (memang untuk publik). `/tts/{kata}` dibatasi
    hanya untuk 40 nama kelas, tetapi tetap bisa dipanggil berulang oleh
    pengunjung. Bila perlu, tambahkan rate limit di depan Render.

---

## 9. Berkas uji yang dipakai

Skrip uji ada di `laporan_diagnosis/` (dijalankan dari akar proyek):

| Berkas | Fungsi |
|---|---|
| `uji_deploy_ws.py` | uji WebSocket, isolasi sesi, batas frame |
| `uji_deploy_browser.py` | uji kamera + pipeline di Chrome headless, tangkapan layar |
| `uji_beban_deploy.py` | uji 4 klien paralel, latensi per frame |
| `uji_batas_sesi.py` | uji batas jumlah sesi |
| `hasil_uji_*.json` | data mentah hasil uji |
