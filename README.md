# Notification Server

Tells browsers that something changed. A backend publishes short messages to channels
over HTTP, and browsers receive them over a WebSocket.

- The backend decides who may follow which channel. The server only
  keeps the IDs that the backend sends.
- Messages are delivered to connected clients only. One may get lost, so treat a message
  as a hint to fetch again, and keep a slow poll as a backup.

There is a ready-made client for Drupal: the
[Notification Server module](https://www.drupal.org/project/notification_server).

## How it works

```mermaid
sequenceDiagram
    participant B as Browser
    participant A as Your backend
    participant N as Notification Server
    B->>A: I want to follow news.sports
    A->>A: May this visitor do that?
    A->>N: POST /api/sessions (API key, channels, group)
    N-->>A: token, valid for 60 seconds
    A-->>B: token
    B->>N: open WebSocket, send {"type":"auth","token":"…"}
    N-->>B: {"type":"connected", …}
    A->>N: POST /api/notifications (API key, channel, message)
    N-->>B: {"type":"notification", …}
```

- **Session**: a list of channels that one connection may receive. To follow other
  channels, create a new session and connect again.
- **Token**: opens one connection, once. Send it as the first message within 5 seconds.
  It never belongs in a URL, because URLs end up in logs.
- **15 minutes**: a connection is closed after that time. The browser asks your backend
  for a new session, so access is checked again.
- **Group**: an optional ID that you choose, such as a hash of the login session. One
  call closes all connections of the group, for example on logout.

## Setup

You need Node.js 22.13 or later and Redis 6 or later.

```bash
npm install
cp .env.example .env   # set API_KEY and REDIS_URL
npm run build
npm start
```

With Docker: `API_KEY=change-me docker compose up`. The API is then on port 3001 and the
WebSocket on port 8081.

The image is `ghcr.io/d34dman/notification-server`. Use a version in production:

| Tag | Version |
|---|---|
| `2.1`, `2.1.0` | This version |
| `next` | The newest build of 2.x from `main` |
| `latest` | Stays on 1.x, because 2.x does not work with clients made for 1.x |

### Environment variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | required | HTTP port |
| `WS_PORT` | required | WebSocket port |
| `REDIS_URL` | required | Redis connection URL |
| `API_KEY` | required | Secret that backends send with every call |
| `UNSAFE_NO_API_KEY` | `false` | `true` starts the server without an API key |
| `CORS_ORIGIN` | `*` | Allowed origins, comma-separated |
| `TRUST_PROXY` | unset | Number of reverse proxies, or their addresses or subnets |
| `MAX_CONNECTIONS_PER_IP` | unset | Open WebSocket connections per IP address, no limit when unset |
| `LOG_LEVEL` | `info` | `error`, `warn`, `info` or `debug` |
| `REDIS_KEY_PREFIX` | `notification-server` | Prefix of all Redis keys |
| `HISTORY_TTL` | `604800` | Seconds until the history of a quiet channel is dropped |

## HTTP API

Send the API key as `X-API-Key: <key>` or `Authorization: Bearer <key>`. Details are in
`openapi.yaml`.

| Call | Purpose |
|---|---|
| `POST /api/sessions` | Create a session: `{"channels": ["news.sports"], "group": "abc", "user": "12", "accessAge": 0.2}`. Only `channels` is required |
| `DELETE /api/sessions/{clientId}` | Close one client |
| `DELETE /api/groups/{group}` | Close all clients of a group |
| `POST /api/recheck` | Close all clients of a channel or user, so that your backend checks access again: `{"channel": "news.sports"}` or `{"user": "12"}` |
| `POST /api/notifications` | Publish: `{"channel": "news.sports", "message": "text"}` |
| `GET /api/notifications/{channel}` | Latest messages, up to 1000 are kept |
| `GET /api/ws/stats` | Number of connections, memory and uptime |
| `GET /api/health` | Health check, without API key |

- Channel names have 1 to 128 letters, numbers and `.` `_` `-` `/`, and start with a
  letter or number.
- Messages are strings of up to 65,536 characters. Encode anything else as JSON.
- Publishing also works while Redis is down. Only the history is missing then.
- A removed group cannot get new sessions for one minute.
- Call `recheck` when a channel or user loses access. All their clients are closed at once,
  come back and get a new session, if your backend still allows it. With many clients this
  is spread over up to a minute.
- Send `accessAge` with each session: the seconds since your backend started to check access,
  including the time to load the user. A session is then refused with 409 if there was a
  recheck since. Allow at most one second for this call. Without `accessAge`, sessions shortly
  after a recheck last only 30 seconds.
- Requests with a valid API key are not rate limited. All others are limited to 100
  requests a minute per IP address, of which 30 may be writes.

```bash
curl -X POST http://localhost:3000/api/sessions \
  -H "X-API-Key: $API_KEY" -H "Content-Type: application/json" \
  -d '{"channels": ["news.sports"]}'

curl -X POST http://localhost:3000/api/notifications \
  -H "X-API-Key: $API_KEY" -H "Content-Type: application/json" \
  -d '{"channel": "news.sports", "message": "Hello"}'
```

## WebSocket

Details are in `asyncapi.yaml`.

```javascript
const ws = new WebSocket("wss://notifications.example.com");
ws.onopen = () => ws.send(JSON.stringify({ type: "auth", token }));
ws.onmessage = event => {
  const message = JSON.parse(event.data);
  if (message.type === "notification") {
    console.log(message.channel, message.data.message);
  }
};
```

| Close code | Meaning | What to do |
|---|---|---|
| 4001 | No valid token | Get a new token, wait longer after each failure |
| 4002 | The 15 minutes are over | Get a new token |
| 4003 | The backend removed the client or its group, or wants to check access again | Ask the backend again, it may refuse now |

Reconnect after any other code as well, with growing and slightly random waits.

### Catching up after an interruption

Every message from the server has a `cursor`. Send the last one when you connect again:
`{ type: "auth", token, cursor }`. If the answer has `resumed: true`, the messages you
missed follow. If it is `false`, load your data again, because messages may be missing.

The server remembers the last 5 minutes, up to 1000 messages, and sends up to 100 of them
or 256 KB.
A client can get messages from these 5 minutes that are older than its access to a channel.
It remembers nothing after a restart.

### Coming back after a recheck

Before a recheck closes a connection, the client gets `{ type: "recheck", within: 4 }`. Wait
one second plus a random part of `within` seconds, then ask your backend for a new token.

## Production

- Put a reverse proxy with TLS in front of both ports, and set `TRUST_PROXY`.
- Keep the HTTP port private if only your backend uses it. Browsers need the WebSocket
  port only.
- Set `MAX_CONNECTIONS_PER_IP`, for example to `100`. Every open tab is one connection, two
  while it is replaced, and offices often share one address. Behind a proxy this needs `TRUST_PROXY`, or all visitors
  count as one.
- Set `CORS_ORIGIN` to your sites, and protect Redis with a password.
- Run one instance. Connections and sessions are kept in its memory, so a second instance
  behind the same address would not deliver every message.
- Use one server for each site or environment, or make sure that channel names and
  user IDs differ.
  Everybody with the API key can publish to every channel.

## Development

```bash
npm test             # needs Redis at REDIS_URL, default redis://localhost:6379
npm run lint
npm run dev          # restarts on changes
npm run demo:client  # demo page, see demo/client/README.md
```

## License

MIT, see `LICENSE`.
