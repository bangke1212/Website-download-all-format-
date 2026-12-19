FROM node:22-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg python3 python3-pip ca-certificates \
 && pip3 install --no-cache-dir --break-system-packages -U yt-dlp \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.js ./
COPY public ./public
COPY scripts ./scripts
RUN mkdir -p downloads && chown -R node:node /app
USER node

ENV PORT=3000 HOST=0.0.0.0 DOWNLOAD_DIR=/app/downloads
EXPOSE 3000
CMD ["node", "server.js"]
