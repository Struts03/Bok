# Backend för bokföringsautomaten: API, webb, tolkning och utkorg i en process.
FROM node:22-slim
ENV NODE_ENV=production
WORKDIR /app
# OCR för foton och inskannade PDF:er: Tesseract med svenska, pdftoppm och ImageMagick (rätar upp foton).
RUN apt-get update \
  && apt-get install -y --no-install-recommends tesseract-ocr tesseract-ocr-swe tesseract-ocr-eng poppler-utils imagemagick \
  && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY tsconfig.json ./
COPY src ./src
COPY web ./web
# Originalen sparas här. Montera en beständig volym, annars försvinner de vid omstart.
# Koden läsbar för node även om filerna checkades ut med snäva rättigheter.
RUN chmod -R a+rX /app/src /app/web /app/tsconfig.json /app/package.json && mkdir -p /data/documents && chown -R node:node /data
ENV DOCUMENT_DIR=/data/documents PORT=3000
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://localhost:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "--import", "tsx", "src/main.ts"]
