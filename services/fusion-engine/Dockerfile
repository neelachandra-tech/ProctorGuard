# Multi-stage Dockerfile for ProctorGuard Fusion Engine
FROM golang:1.22-alpine AS builder
WORKDIR /app
COPY go.mod ./
COPY *.go ./
RUN CGO_ENABLED=0 go build -ldflags="-s -w" -o fusion-engine .

FROM scratch
WORKDIR /app
COPY --from=builder /app/fusion-engine .
EXPOSE 8081
ENTRYPOINT ["./fusion-engine"]
