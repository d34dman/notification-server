# Docker example

Runs the published image together with Redis.

```bash
cd docker
export API_KEY=change-me
docker compose up -d

curl -X POST http://localhost:3000/api/notifications \
  -H "X-API-Key: $API_KEY" -H "Content-Type: application/json" \
  -d '{"channel": "news", "message": "Hello"}'

curl -H "X-API-Key: $API_KEY" http://localhost:3000/api/notifications/news
```
