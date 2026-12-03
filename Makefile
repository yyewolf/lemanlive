.PHONY: test build dev graph update-graph

test:
	go test ./...
	@if [ -f web/package.json ]; then pnpm -C web test; fi

build:
	pnpm -C web build
	go build -tags timetzdata -o bin/lemanlive ./cmd/lemanlive

dev:
	go run -tags timetzdata ./cmd/lemanlive

graph:
	go run ./cmd/railgraph -o $${LEMANLIVE_GRAPH:-./cache/graph.bin} $(PBF)

update-graph:
	go run -tags timetzdata ./cmd/lemanlive update-graph
