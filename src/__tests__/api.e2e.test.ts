import { auth, API_KEY, startServer, TestServer, uniqueChannel } from "./helpers";

describe("HTTP API", () => {
  let server: TestServer;

  beforeAll(async () => {
    server = await startServer();
  });
  afterAll(() => server.stop());

  describe("GET /api/health", () => {
    it("should work without an API key", async () => {
      const response = await server.api.get("/api/health").expect(200);
      expect(response.body).toEqual({ status: "ok", timestamp: expect.any(String) });
    });
  });

  describe("Authentication", () => {
    it.each([
      ["get", "/api/ws/stats"],
      ["get", "/api/notifications/demo"],
      ["post", "/api/notifications"],
    ] as const)("should return 401 for %s %s without or with a wrong key", async (method, path) => {
      await server.api[method](path).expect(401);
      await server.api[method](path).set({ "X-API-Key": "wrong" }).expect(401);
    });

    it("should accept the key as X-API-Key and as Bearer token", async () => {
      await server.api.get("/api/ws/stats").set({ "X-API-Key": API_KEY }).expect(200);
      await server.api
        .get("/api/ws/stats")
        .set({ Authorization: `Bearer ${API_KEY}` })
        .expect(200);
    });
  });

  it.each(["/api/notifications", "/api/sessions"])(
    "should return 400 for POST %s without a body",
    async path => {
      await server.api.post(path).set(auth).expect(400);
    }
  );

  describe("POST /api/notifications", () => {
    const publish = (body: object) => server.api.post("/api/notifications").set(auth).send(body);

    it("should publish to a channel that nobody follows", async () => {
      const notification = { channel: uniqueChannel(), message: "Test notification" };
      const response = await publish(notification).expect(200);
      expect(response.body).toEqual({
        id: expect.any(String),
        ...notification,
        timestamp: expect.any(Number),
      });
    });

    it("should return 400 for a missing message", async () => {
      await publish({ channel: "demo" }).expect(400);
    });

    it.each(["a:b", "foo*bar", "../etc", ""])("should return 400 for channel '%s'", async name => {
      await publish({ channel: name, message: "x" }).expect(400);
    });

    it("should return 400 for messages that are not strings or too long", async () => {
      await publish({ channel: "demo", message: { type: "x" } }).expect(400);
      await publish({ channel: "demo", message: "x".repeat(65537) }).expect(400);
    });
  });

  describe("GET /api/notifications/:channel", () => {
    it("should accept messages up to the limit, however they are encoded", async () => {
      for (const message of ["\u0001".repeat(65536), "ü".repeat(65536)]) {
        await server.api
          .post("/api/notifications")
          .set(auth)
          .send({ channel: "demo.long", message })
          .expect(200);
      }
    });

    it.each(["1.5", "0", "-3", "abc", "1001"])(
      "should return 400 for the limit %s",
      async limit => {
        await server.api.get(`/api/notifications/demo?limit=${limit}`).set(auth).expect(400);
      }
    );

    it("should return the latest messages first and respect the limit", async () => {
      const channel = uniqueChannel();
      for (const message of ["one", "two", "three"]) {
        await server.api.post("/api/notifications").set(auth).send({ channel, message });
      }
      const response = await server.api
        .get(`/api/notifications/${channel}?limit=2`)
        .set(auth)
        .expect(200);
      expect(response.body.map((n: { message: string }) => n.message)).toEqual(["three", "two"]);
    });

    it("should return an empty list for an unused channel", async () => {
      const response = await server.api
        .get(`/api/notifications/${uniqueChannel()}`)
        .set(auth)
        .expect(200);
      expect(response.body).toEqual([]);
    });
  });

  describe("GET /api/ws/stats", () => {
    it("should return statistics", async () => {
      const response = await server.api.get("/api/ws/stats").set(auth).expect(200);
      expect(response.body).toMatchObject({
        websocket: { totalClients: 0 },
        memory: expect.any(Object),
        uptime: expect.any(Number),
      });
    });
  });

  describe("Removed endpoints", () => {
    it.each([
      ["post", "/api/clients"],
      ["delete", "/api/clients/a"],
      ["post", "/api/channels"],
      ["delete", "/api/channels/a"],
      ["post", "/api/channels/a/access/b"],
      ["post", "/api/channels/a/subscribe"],
      ["get", "/api/channels/a/subscribers"],
    ] as const)("should return 404 for %s %s", async (method, path) => {
      await server.api[method](path).set(auth).expect(404);
    });
  });
});
