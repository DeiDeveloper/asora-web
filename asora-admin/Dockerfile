FROM node:24-bookworm-slim

WORKDIR /app/asora-admin
COPY asora-admin/package.json ./package.json
COPY asora-admin/server.js ./server.js
COPY asora-admin/admin.html ./admin.html
COPY asora_paraguay_conservaci_n_y_monitoreo_de_aves.html /app/asora_paraguay_conservaci_n_y_monitoreo_de_aves.html
COPY asora-logo.png /app/asora-logo.png
COPY images /app/images

ENV NODE_ENV=production
ENV DATA_DIR=/var/data
EXPOSE 4173

CMD ["node", "server.js"]
