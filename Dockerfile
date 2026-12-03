FROM node:22.18-slim
WORKDIR /app
COPY . .
RUN npm ci --omit=dev -w @clms/server -w @clms/checker-c
WORKDIR /app/server
USER node
CMD ["node", "src/index.ts"]
