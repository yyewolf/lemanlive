.PHONY: test build dev

test:
	go test ./...
	@if [ -f web/package.json ]; then pnpm -C web test; fi

build:
	pnpm -C web build
	go build -tags timetzdata -o bin/lemanlive ./cmd/lemanlive

dev:
	go run -tags timetzdata ./cmd/lemanlive
