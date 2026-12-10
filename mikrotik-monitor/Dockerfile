# Build dari folder induk (pulse/), BUKAN dari dalam mikrotik-monitor/:
#   docker build -f mikrotik-monitor/Dockerfile -t pulse:latest .
# Portal pelanggan (client area + halaman isolir) ikut masuk image di /portal-pelanggan.
FROM node:22-alpine
WORKDIR /app
COPY mikrotik-monitor/package*.json ./
RUN npm ci --omit=dev
COPY mikrotik-monitor/ ./
COPY portal-pelanggan/ /portal-pelanggan/
# data/ dimount sebagai volume per tenant; jangan pernah di-bake ke image
RUN rm -rf data && mkdir data && chown -R node:node /app /portal-pelanggan
USER node
EXPOSE 4000
CMD ["node", "server.js"]
