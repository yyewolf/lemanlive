# Base images are pinned by digest; Dependabot keeps them current.
# The web and Go stages run on the build host's platform and cross-compile,
# so a multi-arch build needs no emulation.
FROM --platform=$BUILDPLATFORM node:25-alpine@sha256:bdf2cca6fe3dabd014ea60163eca3f0f7015fbd5c7ee1b0e9ccb4ced6eb02ef4 AS web
WORKDIR /src/web
# Node 25 no longer bundles corepack; install the pnpm pinned in packageManager.
RUN npm install -g pnpm@11.5.2
COPY web/package.json web/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY web/ ./
RUN pnpm build

FROM --platform=$BUILDPLATFORM golang:1.27-alpine@sha256:70bd7ddea8b6cbe5d6943cde279d6b67feb10cc924fb9100d1d8757c1575b280 AS build
ARG TARGETOS TARGETARCH
ARG VERSION=dev
WORKDIR /src
ENV CGO_ENABLED=0
COPY go.mod go.sum ./
RUN go mod download
COPY . .
COPY --from=web /src/web/dist ./web/dist
RUN GOOS=$TARGETOS GOARCH=$TARGETARCH go build -tags timetzdata -trimpath \
    -ldflags="-s -w -X main.version=${VERSION}" -o /out/lemanlive ./cmd/lemanlive

FROM gcr.io/distroless/static-debian12@sha256:d75cdd72874d4790092fcb1b058493ecf6bb5bf2b2b897045b00ff01d91843f2
WORKDIR /app
COPY --from=build /out/lemanlive /app/lemanlive
COPY feeds.yaml /app/feeds.yaml
ENV LEMANLIVE_CACHE=/cache \
    LEMANLIVE_FEEDS=/app/feeds.yaml \
    LEMANLIVE_GRAPH=/cache/graph.bin
VOLUME /cache
EXPOSE 8080
ENTRYPOINT ["/app/lemanlive"]
