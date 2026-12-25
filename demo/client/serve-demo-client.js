/**
 * Demo page with a tiny backend.
 *
 * The backend part does what your application would do: it keeps the API key,
 * decides which channels a visitor may follow, and publishes messages.
 */
require("dotenv").config();
const http = require("http");
const fs = require("fs");
const path = require("path");
const { program } = require("commander");

program.option("-p, --port <number>", "Port to run the demo on", "8081").parse(process.argv);

const port = parseInt(program.opts().port, 10);
const API_URL = process.env.API_URL || `http://localhost:${process.env.PORT || 3000}`;
const WS_URL = process.env.WS_URL || `ws://localhost:${process.env.WS_PORT || 8080}`;
const CHANNEL = "demo";

async function callApi(endpoint, body) {
  const response = await fetch(API_URL + endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-API-Key": process.env.API_KEY || "" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

const routes = {
  "GET /": (req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    fs.createReadStream(path.join(__dirname, "demo-client.html")).pipe(res);
  },
  // Every visitor may follow the demo channel. A real backend checks access here.
  "POST /connect": async (req, res) => {
    const { status, body } = await callApi("/api/sessions", { channels: [CHANNEL] });
    const reply = status === 201 ? { url: WS_URL, token: body.token } : body;
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(reply));
  },
  "POST /publish": async (req, res) => {
    let message = "";
    for await (const chunk of req) message += chunk;
    const { status, body } = await callApi("/api/notifications", { channel: CHANNEL, message });
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  },
};

http
  .createServer(async (req, res) => {
    try {
      const route = routes[`${req.method} ${req.url}`];
      if (route) {
        await route(req, res);
      } else {
        res.writeHead(404).end("Not found");
      }
    } catch (error) {
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: `Notification server not reachable: ${error.message}` }));
    }
  })
  .listen(port, "localhost", () => console.log(`Demo at http://localhost:${port}`));
