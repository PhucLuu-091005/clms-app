FROM node:22.18-slim AS build
WORKDIR /app
COPY . .
RUN npm ci -w @clms/client && npm run build -w @clms/client

FROM nginx:alpine
COPY client/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/client/dist /usr/share/nginx/html
