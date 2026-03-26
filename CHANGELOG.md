# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.0.0] - Unreleased

### Added
- API key authentication for all HTTP endpoints (except `/api/health`) via `X-API-Key` header or `Authorization: Bearer` token
- `UNSAFE_NO_API_KEY` environment variable to bypass API key requirement
- HTTP rate limiting: 100 req/min global, 30 req/min for mutations (POST/DELETE)
- WebSocket per-client message throttling: 60 messages/min
- Input validation for channel names and client IDs across all endpoints
- ReDoS protection for access control regex patterns
- Channel name validation on WebSocket subscription messages
- Access control checks on HTTP subscribe/unsubscribe endpoints
- `REDIS_KEY_PREFIX` environment variable for Redis key namespacing
- `ENABLE_DEMO_CHANNEL` environment variable to disable demo channel creation
- `WS_VALIDATION_BATCH_SIZE` environment variable for tuning validation batches
- `ACCESS_CACHE_TTL` environment variable for access control cache duration
- WebSocket max payload limit (100KB) and JSON body size limit (100KB)
- Notification message size limit (64KB)
- Graceful shutdown on SIGINT (in addition to SIGTERM)
- `/api/ws/stats` endpoint for WebSocket connection statistics (authenticated)
- `TRUST_PROXY` environment variable for correct behavior behind reverse proxies
- `ENABLE_TEST_ENDPOINTS` environment variable to opt-in to test endpoints
- WebSocket ping/pong heartbeat for stale connection detection
- CI workflow with lint, build, and test jobs
- Trivy container vulnerability scanning in Docker build CI
- OpenAPI and AsyncAPI specs updated for v2.0.0

### Changed
- **BREAKING:** API key is now required by default — server exits without `API_KEY` unless `UNSAFE_NO_API_KEY=true` is set
- **BREAKING:** `/api/channels/{channel}/subscribers` now returns `{ subscriberCount }` instead of `{ subscribers: [...] }` (client IDs are no longer exposed)
- **BREAKING:** Redis keys are now prefixed (default: `notification-server`) — existing unprefixed data will not be visible
- **BREAKING:** `Cross-Origin-Opener-Policy` changed from `unsafe-none` to `same-origin`
- **BREAKING:** Docker Compose ports changed from `3000:3000`/`8080:8080` to `3001:3000`/`8081:8080`
- Stats endpoint (`/api/ws/stats`) moved behind authentication
- Subscriber IDs redacted from stats endpoint responses
- WebSocket client validation switched from per-client timers to batched global validation
- O(1) WebSocket client lookup via reverse map
- Client disconnect now preserves subscriptions for reconnection
- Error responses sanitized to prevent information disclosure
- Routine log messages downgraded from `info` to `debug`
- `winston` moved from devDependencies to dependencies
- `@types/*` packages moved to devDependencies
- Dockerfile uses `npm ci --omit=dev` for production builds
- Docker Compose network no longer marked as `internal`

### Performance
- Redis pipelines for subscribe/unsubscribe operations (2 round-trips → 1)
- Redis pipeline for notification storage (`lpush` + `ltrim` batched)
- Redis pipeline for channel deletion (all DEL/SREM ops in single round-trip)
- Broadcast notifications pre-serialize JSON once instead of per-subscriber
- Broadcast access checks run in parallel (`Promise.allSettled`) instead of sequentially
- Broadcast cleanup (revoked/disconnected clients) deferred to after message delivery
- Batched `hgetall` via pipeline in `getAccessibleChannels` (N queries → 1)
- Compiled regex cache for access control pattern matching (avoids re-compilation)
- LRU eviction for access control cache (replaces FIFO for better hit rates)
- Per-message client validation replaced with staleness-based check (Redis call only when validation is overdue)
- API key auth Buffer cached and re-computed only on key rotation
- Parallel channel unsubscribes on client disconnect (`Promise.allSettled`)
- Immediate WebSocket disconnect on client deletion via HTTP API

### Fixed
- Memory leak where disconnected clients remained in the internal registry
- Dead client processing in validation cycles
- Subscriptions preserved for temporarily disconnected clients
- `npm audit` vulnerabilities resolved

### Security
- API key authentication middleware with timing-safe comparison
- Input validation prevents Redis key injection via character allowlists
- ReDoS protection rejects unsafe regex patterns (nested quantifiers, >256 chars)
- Access control enforced on HTTP subscribe/unsubscribe endpoints
- Error middleware no longer exposes raw error messages to clients
- Client ID generation endpoint no longer returns detailed error messages
- Access control results cached with bounded cache (10,000 entries max)
- Configurable `TRUST_PROXY` for correct rate limiting and IP logging behind reverse proxies
- Notification `limit` query parameter clamped to 1–1000
- `maxSubscribers` channel rule now enforced on HTTP and WebSocket subscribe
- Test endpoint gated behind `ENABLE_TEST_ENDPOINTS` flag (previously exposed in all non-production envs)
- Client metadata validated to max 1KB to prevent Redis memory abuse
- `JSON.parse` on Redis-stored access control data wrapped in safe fallback to prevent crashes on corruption
- Floating promises in broadcast cleanup annotated with `void` to prevent unhandled rejections
- WebSocket ping/pong heartbeat (30s) detects and terminates stale connections
- CORS wildcard warning logged when `CORS_ORIGIN` is not set
- Redis port no longer exposed to host in Docker Compose
- `wget` removed from Docker image; health checks use Node.js
- Trivy container vulnerability scanning enabled in CI pipeline

## [1.0.0] - 2025-08-16

### Added
- Real-time notification server with WebSocket support
- Redis-backed notification storage and subscription management
- Channel-based pub/sub with access control rules (public/private channels, allowed client IDs, regex patterns)
- HTTP API for notifications, channels, clients, and subscriptions
- WebSocket API for real-time message delivery and subscription management
- Client ID generation and validation with configurable expiration
- CORS configuration with multi-origin support
- Docker and Docker Compose deployment
- GitHub Actions workflow for Docker image builds (GHCR)
- OpenAPI and AsyncAPI specifications
- End-to-end test suite
- Demo client application

[Unreleased]: https://github.com/nicxvan/notification-server/compare/v2.0.0...HEAD
[2.0.0]: https://github.com/nicxvan/notification-server/compare/v1.0.0...v2.0.0
[1.0.0]: https://github.com/nicxvan/notification-server/releases/tag/v1.0.0
