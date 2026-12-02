FROM node:22-bookworm-slim AS builder

WORKDIR /app
COPY package*.json ./
RUN npm ci --include=dev
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:22-bookworm-slim AS runner

RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg ca-certificates fonts-noto-core fonts-crosextra-carlito fontconfig \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV NODE_ENV=production

COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=builder /app/dist ./dist
COPY assets ./assets

RUN mkdir -p /usr/local/share/fonts/aifeedhq /etc/fonts/conf.d \
  && cp -r /app/assets/fonts/* /usr/local/share/fonts/aifeedhq/ \
  && printf '<fontconfig><alias><family>Calibri</family><prefer><family>Carlito</family></prefer></alias></fontconfig>\n' > /etc/fonts/conf.d/99-aifeedhq-fonts.conf \
  && fc-cache -f

RUN mkdir -p /app/uploads
EXPOSE 5000

CMD ["node", "dist/index.js"]
