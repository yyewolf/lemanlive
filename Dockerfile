FROM node:24-alpine AS web
WORKDIR /src/web
RUN corepack enable
COPY web/package.json web/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY web/ ./
RUN pnpm build

FROM golang:1.27-alpine AS build
WORKDIR /src
ENV CGO_ENABLED=0
COPY go.mod go.sum ./
RUN go mod download
COPY . .
COPY --from=web /src/web/dist ./web/dist
RUN go build -tags timetzdata -trimpath -ldflags="-s -w" -o /out/lemanlive ./cmd/lemanlive

FROM gcr.io/distroless/static-debian12
WORKDIR /app
COPY --from=build /out/lemanlive /app/lemanlive
COPY feeds.yaml /app/feeds.yaml
ENV LEMANLIVE_CACHE=/cache \
    LEMANLIVE_FEEDS=/app/feeds.yaml \
    LEMANLIVE_GRAPH=/cache/graph.bin
VOLUME /cache
EXPOSE 8080
ENTRYPOINT ["/app/lemanlive"]
