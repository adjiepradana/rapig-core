FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY main.js ./
COPY clusters ./clusters
COPY config ./config
COPY dashboard ./dashboard
COPY gateway ./gateway
COPY shared ./shared
COPY scripts/pulihkan-cadangan.js scripts/koreksi-gramasi.js ./scripts/
RUN mkdir -p /data && chown -R node:node /app /data
USER node
# DATABASE_URL (PostgreSQL) must be set at run time. /data keeps the encryption keys and policies.
ENV RAPIG_DATA_DIR=/data
# Policy edits from the dashboard live on the volume; trust X-Forwarded-For only from our ingress proxy.
ENV RAPIG_CONFIG_DIR=/data/config
ENV RAPIG_TRUST_PROXY=1
ENV RAPIG_HSTS=1
EXPOSE 3000 8080
CMD ["node", "--disable-warning=ExperimentalWarning", "main.js"]
