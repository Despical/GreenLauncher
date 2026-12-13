FROM node:22-alpine
WORKDIR /app
COPY server.mjs ./
RUN mkdir /data && chown node:node /data
USER node
ENV PORT=8095 DATA_DIR=/data
EXPOSE 8095
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:8095/skins/health >/dev/null || exit 1
CMD ["node", "server.mjs"]
