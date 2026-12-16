# Final Pre-Deploy Audit — BISINDO Recognition

Tanggal: 2026-12-16
Lokasi paket: `E:\BISINDO\BISINDO_DEPLOY`
Lingkungan uji: Windows 11, Python 3.11.9, server lokal port 8022, headless
browser Chrome (kamera palsu) dari audit sebelumnya.
Tidak ada deployment, pendaftaran layanan, atau pembayaran yang dilakukan.
Model final, scaler, dan class names tidak diubah.

## Ringkasan jawaban

| Pertanyaan | Jawaban |
|---|---|
| Siap diunggah ke repository? | **Ya** (isi paket bersih, ZIP siap). |
| Docker sudah teruji? | **Belum.** Docker dan WSL tidak tersedia di mesin ini. Image belum pernah dibangun. |
| Estimasi RAM | Diam **±423 MB**; 1 pengguna aktif **±639 MB**; 2 pengguna **±847 MB**; 4 pengguna **±1,27 GB** (working set, Windows). Tambahan ±210 MB per sesi aktif. |
| Siap publikasi di Render gratis 512 MB? | **Tidak.** RAM diam saja ±423 MB. Satu pengguna sudah melewati 512 MB. |
| Kendala sebelum publikasi | (1) Docker belum dibangun/diuji di Linux; (2) paket hosting 512 MB tidak cukup — perlu paket lebih besar atau perubahan batas; (3) ambang 0,80 tidak tercapai video contoh (Tinggi 76,5%); (4) pemutaran suara TTS di perangkat belum diverifikasi; (5) paritas MediaPipe 0.10.21 baru 12 frame. |

---

## 1. RAM dan batas pengguna

Diukur dengan `laporan_diagnosis/audit_ram_deploy.py` (menghitung seluruh
proses pohon server: launcher python + proses uvicorn). Angka **working set**
adalah RAM fisik yang sedang dipakai; **private** adalah memori commit privat
Windows. Nilai `sessions` diambil dari `/health`.

Konfigurasi saat uji: `BISINDO_SEGMENTASI=0`, `BISINDO_MAX_SESSIONS=4`,
`BISINDO_THRESHOLD=0.80`, model 96 fitur.

| Kondisi | Working set | Private | `/health sessions` |
|---|---:|---:|---:|
| Server diam (setelah siap) | 422,8 MB | 867,7 MB | 0 |
| 1 klien WS terhubung, belum kirim frame | 566,3 MB | 1.037,4 MB | 1 |
| 1 klien WS aktif (30 frame, 3,8 s) | 638,9 MB | 1.103,0 MB | 1 |
| Setelah 1 klien terputus (+2 s) | 438,8 MB | 887,7 MB | **0** |
| 2 klien WS aktif bersamaan | 847,4 MB | 1.335,7 MB | 2 |
| Setelah 2 klien ditutup | 439,0 MB | 893,3 MB | **0** |
| 3 klien WS aktif bersamaan | 1.057,6 MB | 1.567,9 MB | 3 |
| Setelah 3 klien ditutup | 444,9 MB | 917,2 MB | **0** |
| 4 klien WS aktif bersamaan | 1.269,6 MB | 1.803,0 MB | 4 |
| Setelah 4 klien ditutup | 448,1 MB | 917,0 MB | **0** |

Waktu siap server: 7,7 s. Waktu proses 30 frame oleh 1 klien: 3,8 s
(±127 ms/frame, termasuk latensi jaringan lokal dan klien).

Temuan:
- **Penghitung sesi kembali ke 0** setelah klien putus di semua skenario
  (1, 2, 3, dan 4 klien). Tidak ada slot sesi yang bocor.
- RAM turun kembali mendekati angka diam setelah semua klien putus
  (438–448 MB, selisih ±15–25 MB dari angka diam).
- Biaya per sesi: instance MediaPipe Holistic menambah **±144 MB** saat
  koneksi dibuka, lalu **±73 MB** saat frame diproses. Setiap sesi aktif
  tambahan menambah **±210 MB**.
- Batas sesi diuji terpisah (`cek_sesi`):
  - `BISINDO_MAX_SESSIONS=4`: 4 koneksi diterima; koneksi ke-5 menerima
    pesan error "Server sedang melayani jumlah maksimum pengguna..." lalu
    ditutup (kode 1000). `/health sessions` tetap 4, lalu kembali 0 setelah
    semua ditutup.
  - `BISINDO_MAX_SESSIONS=2` (nilai di `render.yaml`): 2 koneksi diterima;
    koneksi ke-3 ditolak dengan pesan yang sama; `sessions` kembali 0.

Evaluasi untuk hosting RAM 512 MB:
- RAM diam 423 MB = 83% dari 512 MB. Notifikasi `.privacy-note` dan aset
  web ada di luar proses ini, tetapi margin tetap sangat kecil.
- 1 pengguna terhubung = 566 MB (di atas 512 MB); 1 pengguna aktif = 639 MB.
- 2 pengguna aktif = 847 MB; 4 pengguna aktif = 1.270 MB.
- **Batas 4 pengguna tidak aman pada hosting 512 MB.** Bahkan
  `BISINDO_MAX_SESSIONS=1` tidak cukup untuk 512 MB: satu pengguna saja
  sudah melewati batas.
- Catatan: angka ini dari Windows. RSS Linux di container bisa berbeda,
  jadi harus diukur ulang dengan `docker stats` pada build Linux pertama.
  Namun selisihnya terlalu besar (566 MB vs 512 MB) untuk dianggap aman.
- Perkiraan kebutuhan: **≥ 1 GB** untuk 1–2 pengguna; **≥ 2 GB** untuk
  4 pengguna agar ada ruang cadangan. Ini keputusan pemilik proyek
  (paket berbayar) dan belum diubah di `render.yaml` (masih `plan: free`,
  `BISINDO_MAX_SESSIONS: "2"`).

---

## 2. Dependensi dan Linux

Berkas: `BISINDO_DEPLOY/requirements.txt`, `Dockerfile`.

Pemeriksaan yang dilakukan:
- Metadata PyPI untuk setiap pin langsung, resolusi dependensi transitif
  dengan marker lingkungan **Linux x86_64 / Python 3.11** (bukan Windows),
  dan pengecekan tag wheel.
- Hasil: **83 paket teresolusi**, semuanya punya wheel yang cocok:
  - wheel CPython 3.11 (`cp311`) x86_64 manylinux, atau
  - wheel `abi3` (mis. `opencv-contrib-python` `cp37-abi3`,
    `protobuf` `cp37-abi3`), atau
  - wheel murni Python (`py3-none-any` / `py2.py3-none-any`).
- Tag glibc tertinggi yang dipakai: **manylinux_2_28** (glibc 2.28).
  Image dasar `python:3.11-slim-bookworm` memakai glibc 2.36, jadi cocok.
  Rincian paket yang butuh manylinux_2_28: `scikit-learn 1.9.1`,
  `h5py 3.16.0`, `mediapipe 0.10.21`.
- `requires_python`: semua pin menerima Python 3.11. `fastapi 0.163.1`,
  `python-multipart 0.0.33`, dan `scikit-learn 1.9.1` mensyaratkan >= 3.11.
- `tensorflow-cpu 2.15.0` tersedia sebagai wheel
  `cp311-cp311-manylinux_2_17_x86_64.manylinux2014_x86_64`. Dependensinya
  cocok dengan pin: `numpy<2` (1.26.4), `protobuf<5` (4.25.9),
  `keras 2.15.0`, `flatbuffers>=23.5.26` (24.3.25), `h5py>=2.9.0` (3.16.0).
- `mediapipe 0.10.21` tersedia sebagai
  `mediapipe-0.10.21-cp311-cp311-manylinux_2_28_x86_64.whl`. Di Dockerfile
  dipasang `--no-deps`, sehingga `jax`, `jaxlib`, `sentencepiece`, dan
  `sounddevice` tidak ikut. Dependensi yang benar-benar dipakai sudah ada
  di requirements: `absl-py`, `attrs`, `flatbuffers`, `matplotlib`,
  `numpy`, `opencv-contrib-python`, `protobuf`.
- Tidak ada dependensi Windows di `requirements.txt` dan tidak ada kode
  `win32`/`msvcrt`/`windll` di `app.py`, template, atau JS.

Catatan yang harus jujur disebut:
- `pip install --dry-run` dengan tag Linux tidak bisa dijalankan di mesin
  Windows karena marker `platform_system == "Windows"` di metadata
  TensorFlow dievaluasi oleh host. Resolusi di atas memakai metadata PyPI
  untuk lingkungan Linux.
- Empat helper MediaPipe dipin ke versi lebih lama dari venv lokal:
  `absl-py` 2.1.0 (lokal 2.5.1), `attrs` 24.2.0 (lokal 26.1.0),
  `flatbuffers` 24.3.25 (lokal 25.12.19), `matplotlib` 3.9.2 (lokal
  3.11.2). Semua tersedia untuk Linux cp311/any dan lolos resolusi, tetapi
  belum diuji jalan (runtime) dengan versi persis itu di Linux.
- Uji paritas `mediapipe 0.10.14` vs `0.10.21` sebelumnya: 12 frame,
  vektor 96 fitur, `max |selisih| = 0.0`, `array_equal = True`.
- **Docker belum teruji.** `docker` tidak ada dan WSL tidak terpasang.
  Image belum pernah dibangun. Tidak ada klaim bahwa image sudah berhasil.

### Daftar periksa build Linux pertama

Jalankan di mesin dengan Docker:

1. `docker build -t bisindo-deploy .` selesai tanpa error; tidak ada paket
   yang dikompilasi dari sumber.
2. `docker run --rm bisindo-deploy python -c "import tensorflow, keras, cv2,
   sklearn, mediapipe, edge_tts, fastapi"` berhasil.
3. Cek `import mediapipe as mp; mp.solutions.holistic.Holistic` bisa dibuat
   tanpa `jax`/`sounddevice`/`sentencepiece`.
4. Jalankan container dengan `-e PORT=8000 -e BISINDO_SEGMENTASI=0
   -e BISINDO_MAX_SESSIONS=2`: log memuat `[OK]` model, scaler, label 40,
   `Input : (None, 30, 96)`, `Cek : input (None,30,96), scaler 96 fitur,
   40 kelas`, `Manifest : 40 kelas, 40 video`.
5. `GET /health` -> 200 `{"status":"ok","classes":40,"threshold":0.8,
   "sessions":0,"max_sessions":2,"segmentation":false}`.
6. `GET /`, `/panduan-gerakan`, `/static/css/style.css`,
   `/static/js/app.js`, `/api/video-manifest`, satu URL video
   (`/api/video/Apa/BISINDO_Apa_001.mp4`) -> 200.
7. Endpoint penelitian/diagnostik lama harus 404; `/api/model-info` 404
   bila `BISINDO_INFO_TOKEN` kosong.
8. Uji WebSocket dari HTTPS: `WS_URL` harus `wss://`. Ping -> pong.
   Kirim 38 frame video contoh: state COLLECTING -> COOLDOWN, confidence
   76,5% (di bawah 0,80, `pred` kosong).
9. Uji batas: buka 2 koneksi, koneksi ke-3 ditolak; tutup semua ->
   `/health sessions` = 0.
10. Uji frame terlalu besar (> `BISINDO_MAX_FRAME_KB`) dan JSON rusak:
    server membalas pesan error dan koneksi tetap hidup.
11. TTS: `GET /tts/Tinggi` -> 200 `Content-Type: audio/mpeg`, byte awal MP3
    valid; kata di luar 40 kelas -> 404. Cek juga bahwa container punya akses
    internet keluar ke layanan edge-tts.
12. Ukur RAM container: `docker stats` saat diam, 1 pengguna aktif,
    dan 2 pengguna aktif. Bandingkan dengan batas paket hosting. Catat
    angka Linux sebagai angka resmi, bukan angka Windows.
13. Pastikan hanya 1 worker uvicorn berjalan dan port mengikuti env `PORT`.
14. Pastikan `/tmp/bisindo_tts` bisa ditulis dan tidak ada file frame atau
    data pengguna yang tersimpan permanen di container.

---

## 3. Validasi model

- `models/model.h5`: 2.107.568 byte, SHA-256 `290233ec1de27d91...` —
  **identik** dengan sumber `eksperimen_fitur_wajah/hasil/model_A/model.h5`.
- `models/scaler.pkl`: 2.728 byte, SHA-256 `f942511ad59563ed...` —
  **identik** dengan sumber model_A; 96 fitur, 42.000 sampel.
- `models/class_names.pkl`: 391 byte, SHA-256 `83f5721254e1faf6...` —
  **identik** dengan sumber model_A; 40 kelas (`Apa` … `Tinggi`).
- Catatan: `model/scaler.pkl` di akar proyek punya hash berbeda dan
  **tidak** dipakai paket deploy.
- Saat startup `app.py` memeriksa: input model `(None, 30, 96)`, scaler
  96 fitur, 40 kelas. Log menunjukkan `[OK] Cek : input (None,30,96), scaler
  96 fitur, 40 kelas` dan `[OK] Input : (None, 30, 96)`.
- Threshold: bawaan kode **0.80**; `render.yaml` juga **0.80**; `/health`
  melaporkan `"threshold": 0.8`. Tidak diubah. Tidak ada pelatihan ulang.

Penjelasan hasil simulasi **Tinggi 76,5%**:
- Uji WebSocket video contoh `Tinggi` menghasilkan confidence **0.7646
  (76,5%)** dengan top-5: Tinggi 76,5%, Pendek 14,4%, Duduk 8,6%,
  Minum 0,2%, Belajar 0,1%.
- Karena 76,5% < 80%, server mengembalikan `pred: ""` dengan alasan
  "Confidence 76.5% < 80% — tidak ditampilkan". UI menampilkan hasil "—",
  bukan kata "Tinggi".
- Artinya: **ini prediksi di bawah ambang, bukan keberhasilan pengenalan.**
  Top-5 tetap boleh tampil sebagai informasi, tetapi kata belum diakui.
- Pada audit sebelumnya, tampilan kata "Tinggi" hanya muncul saat instance
  uji sementara memakai `BISINDO_THRESHOLD=0.5`. Itu bukan konfigurasi
  publik dan tidak dipakai di paket.
- Keputusan apakah ambang 0,80 dipertahankan atau diturunkan tetap milik
  pemilik proyek; audit ini tidak mengubahnya.

---

## 4. TTS dan WebSocket

WebSocket:
- `website/static/js/app.js` baris 23–24:
  `WS_PROTOCOL = location.protocol === 'https:' ? 'wss:' : 'ws:'` dan
  `WS_URL = ${WS_PROTOCOL}//${location.host}/ws`. Tidak ada URL `ws://`
  yang ditulis tetap di kode. Di HTTPS (Render) koneksi memakai `wss://`.
- Uji koneksi putus: setelah klien menutup koneksi (normal atau mendadak),
  `/health sessions` kembali **0**. Koneksi lain tetap dilayani (`pong`).
  Koneksi yang melewati batas menerima pesan error lalu ditutup.
- Frame terlalu besar dan JSON rusak ditolak tanpa memutus sesi.
- Uji browser sebelumnya memakai HTTP lokal; jalur `wss://` di HTTPS baru
  diverifikasi lewat pembacaan kode, belum diuji di URL HTTPS nyata.

TTS:
- `GET /tts/Tinggi` -> **200**, `Content-Type: audio/mpeg`, 11.232 byte,
  byte awal `ff f3 64 c4` (frame MP3 valid).
- `GET /tts/KataAsing` -> **404** (hanya 40 nama kelas yang dilayani).
- Layanan membutuhkan internet keluar ke edge-tts; bila gagal, endpoint
  mengembalikan 503.
- **Pemisahan yang perlu dicatat:** keberhasilan endpoint audio (status
  200, tipe `audio/mpeg`, byte MP3 valid) **bukan** bukti suara terdengar
  di perangkat pengguna. Pemutaran audio nyata lewat speaker/browser belum
  diverifikasi dalam audit ini (browser headless tidak punya keluaran
  suara). Pada uji threshold 0,5 sebelumnya, browser memang meminta
  `/tts/Tinggi`, tetapi suara yang terdengar belum dicek. Pengguna harus
  mengecek tombol suara/volume di perangkat nyata.

---

## 5. Paket final

Isi `BISINDO_DEPLOY` sebelum laporan ini ditambahkan: **58 berkas, 22 MB**.

| Bagian | Jumlah | Keterangan |
|---|---:|---|
| `app.py` | 1 | backend publik |
| `models/` | 3 | `model.h5`, `scaler.pkl`, `class_names.pkl` |
| `website/templates/` | 2 | `index.html`, `panduan.html` |
| `website/static/css/` | 2 | `style.css`, `panduan.css` |
| `website/static/js/` | 2 | `app.js`, `panduan.js` |
| `website/static/data/` | 1 | `video_manifest.json` (40 kelas, 40 video) |
| `media/video_contoh/` | 40 | 1 video contoh per kelas, 19,5 MB |
| Konfigurasi & dokumen | 7 | `requirements.txt`, `Dockerfile`, `render.yaml`, `README.md`, `deployment_audit.md`, `.dockerignore`, `.gitignore` |

Ditambahkan: `final_predeploy_audit.md` (laporan ini).

Kebersihan paket (diperiksa dengan pencarian berkas):
- Tidak ada dataset latih, `data/fitur_baru`, `.venv`, model eksperimen
  122 fitur, log, file `.npy`, `.env`, cache `__pycache__`, atau berkas
  sementara di dalam `BISINDO_DEPLOY`.
- Tidak ada kredensial/token tertulis di paket. `BISINDO_INFO_TOKEN`
  hanya dibaca dari lingkungan dan diisi manual di dashboard hosting.
- `deployment_audit.md` dipertahankan. `final_predeploy_audit.md` juga
  dikecualikan dari image Docker lewat `.dockerignore` (tetap ada di repo).
- Komentar di `requirements.txt` diperbaiki agar akurat: 4 helper MediaPipe
  memang dipin ke versi berbeda dari venv lokal (lihat bagian 2).
- ZIP dibuat: `E:\BISINDO\BISINDO_DEPLOY.zip` (di luar folder paket, berisi
  folder `BISINDO_DEPLOY/` lengkap dengan kedua laporan audit, tanpa cache
  atau berkas sementara). Ukuran dan SHA-256 dilaporkan di jawaban akhir.

---

## 6. Kendala yang harus diselesaikan sebelum publikasi

1. **Docker belum pernah dibangun.** Wajib menjalankan daftar periksa
   bagian 2 di mesin ber-Docker/Linux sebelum publikasi.
2. **RAM hosting.** Paket Render gratis 512 MB tidak cukup: diam ±423 MB,
   1 pengguna ±566–639 MB, 2 pengguna ±847 MB. Perlu keputusan pemilik:
   - pakai paket hosting dengan RAM ≥ 1 GB (1–2 pengguna) atau ≥ 2 GB
     (hingga 4 pengguna), atau
   - ubah `render.yaml` (plan dan `BISINDO_MAX_SESSIONS`) setelah paket
     dipilih. Belum diubah oleh audit ini.
3. **Ukur ulang RAM di Linux** (`docker stats`) karena angka saat ini dari
   Windows.
4. **Ambang 0,80:** video contoh kelas Tinggi hanya mencapai 76,5%, jadi
   tidak ditampilkan sebagai hasil. Ini perilaku benar sesuai konfigurasi,
   tetapi harus diputuskan apakah diterima atau ambang diubah.
5. **Paritas MediaPipe 0.10.21** baru diuji pada 12 frame; perlu uji penuh
   di container Linux.
6. **Pemutaran suara TTS di perangkat** belum diverifikasi; hanya endpoint
   audio yang terbukti. Perlu uji manual di browser nyata.
7. **TTS butuh internet keluar**; perilaku bila hosting memblokir akses
   edge-tts belum diuji di Render (endpoint akan mengembalikan 503).
8. **`wss://` di HTTPS** sudah benar di kode, belum diuji di URL HTTPS
   nyata.
9. Proyek ini bukan repositori git; unggah manual isi folder/ZIP ke GitHub
   diperlukan sebelum Render dapat membaca `render.yaml`.

---

## 7. Status akhir

- **Siap diunggah ke repository: YA.** Paket bersih, model tidak berubah,
  tidak ada rahasia, laporan lengkap, ZIP tersedia.
- **Siap publikasi hosting: BELUM.** Tunggu build dan uji Linux pertama,
  lalu putuskan paket RAM yang cukup. Jangan memakai paket 512 MB.
