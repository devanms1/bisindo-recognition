# =============================================================================
# BISINDO Recognition — image Docker untuk Render (Linux x86_64, Python 3.11)
# =============================================================================
FROM python:3.11-slim-bookworm

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    TF_CPP_MIN_LOG_LEVEL=2 \
    MALLOC_ARENA_MAX=2 \
    OMP_NUM_THREADS=2 \
    BISINDO_SEGMENTASI=0 \
    TTS_CACHE_DIR=/tmp/bisindo_tts \
    APP_HOME=/app

# Pustaka sistem yang dibutuhkan OpenCV dan TensorFlow.
# libgl1 + libglib2.0-0 : OpenCV (dipakai mediapipe)
# libgomp1              : OpenMP untuk TensorFlow
RUN apt-get update && apt-get install -y --no-install-recommends \
        libgl1 \
        libglib2.0-0 \
        libgomp1 \
        libsm6 \
        libxext6 \
        libxrender1 \
        ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# 1) MediaPipe dipasang lebih dulu TANPA dependensi.
#    Alasannya: metadata mediapipe 0.10.21 menarik jax, jaxlib, sentencepiece,
#    dan sounddevice yang tidak dipakai aplikasi ini (menambah ± 300 MB).
#    Import mediapipe.python.solutions.* hanya membutuhkan: absl-py, attrs,
#    flatbuffers, matplotlib, numpy, opencv, dan protobuf (sudah ada di
#    requirements.txt dan diuji langsung).
RUN pip install --no-cache-dir --no-deps mediapipe==0.10.21

# 2) Dependensi lain. mediapipe sudah terpasang sehingga tidak diulang dan
#    dependensi opsionalnya tidak ikut ditarik.
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

# 3) Kode aplikasi, template, aset, model, dan video contoh.
COPY app.py ./
COPY website ./website
COPY models ./models
COPY media ./media

# Folder cache TTS (Render memakai disk sementara, isi hilang saat restart).
RUN mkdir -p /tmp/bisindo_tts

EXPOSE 8000

# Satu worker: model dimuat sekali saat startup. Port mengikuti env PORT
# yang diberikan hosting (Render), dengan 8000 sebagai nilai bawaan.
CMD ["sh", "-c", "exec uvicorn app:app --host 0.0.0.0 --port ${PORT:-8000} --workers 1 --ws websockets --ws-max-size 8388608 --proxy-headers --forwarded-allow-ips='*' --timeout-keep-alive 65"]
