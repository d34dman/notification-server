# Demo

A page that shows messages as they arrive, with a tiny backend that keeps the API key,
creates sessions and publishes.

1. Start the notification server (see the main README).
2. Run `npm run demo:client`. It reads `API_KEY`, `PORT` and `WS_PORT` from `.env`. Set
   `API_URL` and `WS_URL` if the server runs elsewhere, and `CORS_ORIGIN` of the server
   must allow `http://localhost:8081`.
3. Open http://localhost:8081 in two windows and send a message.

Use another port with `npm run demo:client -- --port 8082`.
