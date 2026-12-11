FROM node:22-alpine
WORKDIR /app
COPY package.json ./
COPY main.js ./
COPY clusters ./clusters
COPY config ./config
COPY dashboard ./dashboard
COPY gateway ./gateway
COPY shared ./shared
RUN mkdir -p /data && chown -R node:node /app /data
USER node
ENV RAPIG_DATA_DIR=/data
EXPOSE 3000 8080
CMD ["node", "--disable-warning=ExperimentalWarning", "main.js"]
