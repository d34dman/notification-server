import { connect as connectSocket } from "net";
import WebSocket from "ws";
import { auth, startServer, TestServer, uniqueChannel } from "./helpers";

interface Message {
  type: string;
  channel?: string;
  channels?: string[];
  expiresIn?: number;
  resumed?: boolean;
  cursor?: string;
  data?: { message: string };
}

class Client {
  public readonly messages: Message[] = [];
  public readonly closed: Promise<number>;
  private readonly ws: WebSocket;

  constructor(url: string, options: WebSocket.ClientOptions = {}) {
    this.ws = new WebSocket(url, options);
    this.ws.on("message", data => this.messages.push(JSON.parse(data.toString())));
    this.closed = new Promise(resolve => this.ws.on("close", resolve));
  }

  public get isOpen(): boolean {
    return this.ws.readyState === WebSocket.OPEN;
  }

  public opened(): Promise<void> {
    return new Promise(resolve => this.ws.on("open", resolve));
  }

  public send(data: string): void {
    this.ws.send(data);
  }

  public close(): void {
    this.ws.close();
  }

  /** Texts of the notifications received so far. */
  public get received(): (string | undefined)[] {
    return this.messages.filter(m => m.type === "notification").map(m => m.data?.message);
  }
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe("WebSocket", () => {
  let server: TestServer;
  let channel: string;
  const clients: Client[] = [];

  beforeAll(async () => {
    server = await startServer({ authTimeout: 1 });
  });
  afterAll(() => server.stop());
  beforeEach(() => {
    channel = uniqueChannel();
  });
  afterEach(() => clients.splice(0).forEach(client => client.close()));

  const open = async (url = server.wsUrl) => {
    const client = new Client(url);
    clients.push(client);
    await client.opened();
    return client;
  };
  const createSession = async (channels: string[], group?: string) => {
    const response = await server.api.post("/api/sessions").set(auth).send({ channels, group });
    expect(response.status).toBe(201);
    return response.body as { clientId: string; token: string; expiresIn: number };
  };
  const connect = async (channels: string[], group?: string) => {
    const session = await createSession(channels, group);
    const client = await open();
    client.send(JSON.stringify({ type: "auth", token: session.token }));
    await sleep(50);
    expect(client.messages[0]).toEqual({
      type: "connected",
      channels,
      expiresIn: 900,
      resumed: false,
      cursor: expect.any(String),
    });
    return { client, ...session };
  };
  const publish = async (message: string, to = channel) => {
    await server.api
      .post("/api/notifications")
      .set(auth)
      .send({ channel: to, message })
      .expect(200);
    await sleep(50);
  };

  describe("Authentication", () => {
    it("should deliver messages of the channels in the session only", async () => {
      const other = uniqueChannel();
      const { client } = await connect([channel]);
      await publish("for me");
      await publish("not for me", other);
      expect(client.received).toEqual(["for me"]);
      expect(client.messages[1]).toMatchObject({ type: "notification", channel });
    });

    it.each([
      ["a wrong token", JSON.stringify({ type: "auth", token: "wrong" })],
      ["a missing token", JSON.stringify({ type: "auth" })],
      ["another message type", JSON.stringify({ type: "subscribe", channel: "demo" })],
      ["invalid JSON", "nonsense"],
      ["null", "null"],
    ])("should refuse %s", async (_name, message) => {
      const client = await open();
      client.send(message);
      expect(await client.closed).toBe(4001);
      expect(client.messages).toEqual([]);
    });

    it("should refuse a token that was used before", async () => {
      const { token } = await connect([channel]);
      const second = await open();
      second.send(JSON.stringify({ type: "auth", token }));
      expect(await second.closed).toBe(4001);
    });

    it("should close a connection that sends no token in time", async () => {
      const client = await open();
      expect(await client.closed).toBe(4001);
    });

    it("should ignore client IDs and tokens in the URL", async () => {
      const { clientId, token } = await createSession([channel]);
      const client = await open(`${server.wsUrl}?clientId=${clientId}&token=${token}`);
      await publish("x");
      expect(client.received).toEqual([]);
      expect(await client.closed).toBe(4001);
    });

    it("should ignore subscriptions sent by the client", async () => {
      const { client } = await connect([channel]);
      const other = uniqueChannel();
      client.send(JSON.stringify({ type: "subscribe", channel: other }));
      await publish("x", other);
      expect(client.received).toEqual([]);
      expect(client.isOpen).toBe(true);
    });
  });

  describe("Several connections", () => {
    it("should not disturb each other when one opens or closes", async () => {
      const first = await connect([channel], "same-group");
      const second = await connect([channel], "same-group");
      await publish("both");
      first.client.close();
      await first.client.closed;
      await publish("second only");
      expect(first.client.received).toEqual(["both"]);
      expect(second.client.received).toEqual(["both", "second only"]);
      expect(second.client.isOpen).toBe(true);
    });
  });

  describe("Removal", () => {
    it("should stop delivery to a removed client at once", async () => {
      const first = await connect([channel]);
      const second = await connect([channel]);
      await server.api.delete(`/api/sessions/${first.clientId}`).set(auth).expect(200);
      await publish("x");
      expect(first.client.received).toEqual([]);
      expect(await first.client.closed).toBe(4003);
      expect(second.client.received).toEqual(["x"]);
    });

    it("should close all connections of a removed group", async () => {
      const one = await connect([channel], "g1");
      const two = await connect([channel], "g1");
      const unused = await createSession([channel], "g1");
      const other = await connect([channel], "g2");
      const response = await server.api.delete("/api/groups/g1").set(auth).expect(200);
      expect(response.body).toEqual({ closedConnections: 2 });
      await publish("x");
      expect(await one.client.closed).toBe(4003);
      expect(await two.client.closed).toBe(4003);
      expect([...one.client.received, ...two.client.received]).toEqual([]);
      expect(other.client.received).toEqual(["x"]);
      const late = await open();
      late.send(JSON.stringify({ type: "auth", token: unused.token }));
      expect(await late.closed).toBe(4001);
    });

    it("should refuse new sessions of a removed group for a while", async () => {
      const create = (group: string) =>
        server.api
          .post("/api/sessions")
          .set(auth)
          .send({ channels: [channel], group });
      await server.api.delete("/api/groups/removed").set(auth).expect(200);
      await create("removed").expect(409);
      await create("other").expect(201);
    });

    it("should succeed for an unknown client or group", async () => {
      await server.api.delete("/api/sessions/unknown").set(auth).expect(200);
      await server.api.delete("/api/groups/unknown").set(auth).expect(200);
    });
  });

  describe("POST /api/sessions", () => {
    it.each([
      ["no body", {}],
      ["no channels", { channels: [] }],
      ["a string", { channels: "demo" }],
      ["an invalid channel", { channels: ["demo", "a:b"] }],
      ["a channel that is not a string", { channels: [{ a: 1 }] }],
      ["too many channels", { channels: Array.from({ length: 501 }, (_, i) => `c${i}`) }],
      ["an invalid group", { channels: ["demo"], group: "a b" }],
      ["a group that is not a string", { channels: ["demo"], group: 1 }],
    ])("should return 400 for %s", async (_name, body) => {
      await server.api.post("/api/sessions").set(auth).send(body).expect(400);
    });

    it("should need the API key", async () => {
      await server.api
        .post("/api/sessions")
        .send({ channels: ["demo"] })
        .expect(401);
      await server.api.delete("/api/sessions/a").expect(401);
      await server.api.delete("/api/groups/a").expect(401);
    });
  });

  it("should count open connections", async () => {
    const stats = async () =>
      (await server.api.get("/api/ws/stats").set(auth).expect(200)).body.websocket;
    const { client } = await connect([channel]);
    const pending = new Client(server.wsUrl);
    clients.push(pending);
    await pending.opened();
    expect(await stats()).toEqual({ totalClients: 1, pendingClients: 1 });
    client.close();
    pending.close();
    await Promise.all([client.closed, pending.closed]);
    await sleep(50);
    expect(await stats()).toEqual({ totalClients: 0, pendingClients: 0 });
  });

  it("should drop a refused client that does not close the connection", async () => {
    // A plain socket that never answers the close message of the server.
    const { hostname, port } = new URL(server.wsUrl);
    const socket = connectSocket(Number(port), hostname);
    const start = Date.now();
    const closed = new Promise(resolve => socket.on("close", resolve));
    socket.on("data", () => undefined);
    socket.write(
      "GET / HTTP/1.1\r\nHost: test\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
    );
    await closed;
    // The timeout is 1 second here, and the client gets 1 more to close.
    expect(Date.now() - start).toBeGreaterThan(1500);
    expect(Date.now() - start).toBeLessThan(3000);
  });
});

describe("Without Redis", () => {
  it("should still deliver messages, without delay", async () => {
    const server = await startServer({ redisUrl: "redis://127.0.0.1:1" });
    const { body } = await server.api
      .post("/api/sessions")
      .set(auth)
      .send({ channels: ["demo"] });
    const client = new Client(server.wsUrl);
    await client.opened();
    client.send(JSON.stringify({ type: "auth", token: body.token }));
    await sleep(100);
    const start = Date.now();
    await server.api
      .post("/api/notifications")
      .set(auth)
      .send({ channel: "demo", message: "hello" })
      .expect(200);
    expect(Date.now() - start).toBeLessThan(1000);
    await sleep(50);
    expect(client.received).toEqual(["hello"]);
    await server.api.get("/api/notifications/demo").set(auth).expect(500);
    client.close();
    await server.stop();
  });
});

describe("Connection lifetime", () => {
  it("should send pings and drop connections that do not answer", async () => {
    const server = await startServer({ heartbeatInterval: 0.2 });
    const open = async (autoPong: boolean) => {
      const { body } = await server.api
        .post("/api/sessions")
        .set(auth)
        .send({ channels: ["demo"] });
      const client = new Client(server.wsUrl, { autoPong });
      await client.opened();
      client.send(JSON.stringify({ type: "auth", token: body.token }));
      return client;
    };
    const alive = await open(true);
    const dead = await open(false);
    expect(await dead.closed).toBe(1006);
    expect(alive.isOpen).toBe(true);
    expect(alive.messages).toContainEqual({ type: "ping", cursor: expect.any(String) });
    alive.close();
    await server.stop();
  });

  it("should close connections when their time is over", async () => {
    const server = await startServer({ connectionMaxAge: 1 });
    const response = await server.api
      .post("/api/sessions")
      .set(auth)
      .send({ channels: ["demo"] });
    const client = new Client(server.wsUrl);
    await client.opened();
    client.send(JSON.stringify({ type: "auth", token: response.body.token }));
    await sleep(500);
    expect(client.isOpen).toBe(true);
    expect(await client.closed).toBe(4002);
    await server.stop();
  });

  it("should refuse origins that are not allowed", async () => {
    const server = await startServer({ allowedOrigins: ["https://example.com"] });
    const status = (origin: string) =>
      new Promise(resolve => {
        const ws = new WebSocket(server.wsUrl, { origin });
        ws.on("open", () => {
          ws.close();
          resolve(101);
        });
        ws.on("unexpected-response", (_req, res) => resolve(res.statusCode));
      });
    expect(await status("https://example.com")).toBe(101);
    expect(await status("https://evil.example")).toBe(403);
    await server.stop();
  });
});
