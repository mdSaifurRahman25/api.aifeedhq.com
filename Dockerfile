FROM node:22-bookworm-slim AS builder

WORKDIR /app
COPY package*.json ./
RUN npm ci --include=dev
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:22-bookworm-slim AS runner

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ffmpeg \
    ca-certificates \
    curl \
    python3 \
    python3-venv \
    python3-pip \
    fonts-noto-core \
    fonts-crosextra-carlito \
    fontconfig \
    libnss3 \
    libnspr4 \
    libatk1.0-0 \
    libatk-bridge2.0-0 \
    libcups2 \
    libdrm2 \
    libxkbcommon0 \
    libxcomposite1 \
    libxdamage1 \
    libxfixes3 \
    libxrandr2 \
    libgbm1 \
    libasound2 \
    libpango-1.0-0 \
    libcairo2 \
    libxshmfence1 \
    libexpat1 \
    libglib2.0-0 \
  && rm -rf /var/lib/apt/lists/*

RUN python3 -m venv /opt/kokoro-venv \
  && /opt/kokoro-venv/bin/pip install --no-cache-dir kokoro-onnx soundfile \
  && mkdir -p /opt/kokoro-models \
  && (curl -fsSL -L https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.onnx -o /opt/kokoro-models/kokoro-v1.0.onnx \
    && curl -fsSL -L https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/voices-v1.0.bin -o /opt/kokoro-models/voices-v1.0.bin || true)

ENV KOKORO_PYTHON_PATH=/opt/kokoro-venv/bin/python
ENV KOKORO_MODEL_PATH=/opt/kokoro-models/kokoro-v1.0.onnx
ENV KOKORO_VOICES_PATH=/opt/kokoro-models/voices-v1.0.bin

WORKDIR /app
ENV NODE_ENV=production

COPY package*.json ./
RUN npm ci --omit=dev \
  && (npx hyperframes browser ensure || true)
COPY --from=builder /app/dist ./dist
COPY assets ./assets

RUN mkdir -p /usr/local/share/fonts/aifeedhq /etc/fonts/conf.d \
  && cp -r /app/assets/fonts/* /usr/local/share/fonts/aifeedhq/ \
  && printf '<fontconfig><alias><family>Calibri</family><prefer><family>Carlito</family></prefer></alias></fontconfig>\n' > /etc/fonts/conf.d/99-aifeedhq-fonts.conf \
  && fc-cache -f

RUN mkdir -p /app/uploads
EXPOSE 5000

CMD ["node", "dist/index.js"]
