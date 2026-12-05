FROM node:22.18-slim AS build
WORKDIR /app
COPY . .
# Both entry points (D7-6), so the page can move to the other one when its own dies.
ARG VITE_ENTRY_ORIGINS
RUN npm ci -w @clms/client && npm run build -w @clms/client

FROM nginx:alpine AS cert
RUN apk add --no-cache openssl && openssl req -x509 -newkey rsa:2048 -nodes -days 365 -subj "/CN=localhost" \
  -addext "subjectAltName=DNS:localhost,IP:127.0.0.1" -keyout /clms.key -out /clms.crt

FROM nginx:alpine
COPY client/nginx.conf.template /etc/nginx/templates/default.conf.template
COPY --from=cert /clms.crt /clms.key /etc/nginx/certs/
COPY --from=build /app/client/dist /usr/share/nginx/html
