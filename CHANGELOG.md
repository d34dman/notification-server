# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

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

[Unreleased]: https://github.com/nicxvan/notification-server/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/nicxvan/notification-server/releases/tag/v1.0.0
