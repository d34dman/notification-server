# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.1.0] - Unreleased

Works with everything made for 2.0.

### Added
- `POST /api/recheck`: closes all clients of a channel or a user, so that the
  backend checks access again. Use it when somebody loses access
- `POST /api/sessions` accepts `user` and `accessAge`, so that no session is based on an access
  check from before a recheck
- Clients can catch up after an interruption: send the last `cursor` with the token, and
  the missed messages of the last 5 minutes follow
- `MAX_CONNECTIONS_PER_IP` limits open WebSocket connections per IP address

### Fixed
- The Docker image did not know its version and commit

### Changed
- The Docker image tag `latest` stays on 1.x. The newest build of 2.x has the tag `next`

## [2.0.0] - 2026-12-27

A clean major release. Nothing is kept for backward compatibility. The Drupal module
needs its own 2.0.0 with this server.

### Added
- `POST /api/sessions`: the backend names the channels a visitor may follow and gets a
  token for one WebSocket connection
- `DELETE /api/sessions/{clientId}` and `DELETE /api/groups/{group}`: remove clients at once
- WebSocket authentication: the token is the first message and is valid for 60 seconds
- Connections end after 15 minutes, so that the backend checks access again
- API key for all HTTP endpoints except `/api/health`, as `X-API-Key` or `Authorization: Bearer`
- Rate limits for requests without a valid API key: 100 a minute per IP address,
  of which 30 may be writes
- Validation of channel names, and size limits for messages (65,536 characters), JSON bodies (400KB)
  and client messages (8KB)
- `/api/ws/stats` with the number of connections, memory and uptime
- WebSocket ping every 30 seconds to detect dead connections, and a `ping` message that
  lets browsers do the same
- `API_KEY`, `UNSAFE_NO_API_KEY`, `TRUST_PROXY`, `REDIS_KEY_PREFIX` and `HISTORY_TTL`
- Graceful shutdown on SIGINT
- CI with lint, build and tests, and a vulnerability scan of the Docker image

### Changed
- **BREAKING:** the server does not start without `API_KEY`, unless `UNSAFE_NO_API_KEY=true`
- **BREAKING:** channel names may only have letters, numbers and `.` `_` `-` `/`
- **BREAKING:** Redis keys have a prefix, so data of 1.x is not visible
- **BREAKING:** publishing works for every channel, and the history of an unused channel is
  an empty list instead of a 404
- **BREAKING:** Docker Compose uses the ports 3001 and 8081, and needs `API_KEY`
- **BREAKING:** Node.js 22.13 or later is required
- Updated all dependencies, among them Express 5, helmet 9 and ioredis 6
- The Docker image uses Node.js 26 and no longer contains npm; Docker Compose uses Redis 8
- `Cross-Origin-Opener-Policy` changed from `unsafe-none` to `same-origin`
- Message history expires after 7 days without a new message
- Error responses no longer contain internal details

### Removed
- **BREAKING:** `?clientId=` connections
- **BREAKING:** all endpoints below `/api/clients` and `/api/channels`: registering clients,
  creating channels, channel rules and patterns, granting and revoking access, subscribing
- **BREAKING:** `subscribe` and `unsubscribe` WebSocket messages
- The public `demo` channel and the test endpoint
- `CLIENT_ID_EXPIRATION`

### Fixed
- A second tab with the same client ID closed both connections
- Disconnected clients stayed in memory
- A subnet in `TRUST_PROXY` was read as a number of proxies
- Messages were not delivered while Redis was down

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

[Unreleased]: https://github.com/d34dman/notification-server/compare/v2.1.0...HEAD
[2.1.0]: https://github.com/d34dman/notification-server/compare/v2.0.0...v2.1.0
[2.0.0]: https://github.com/d34dman/notification-server/compare/v1.0.0...v2.0.0
[1.0.0]: https://github.com/d34dman/notification-server/releases/tag/v1.0.0
