import { auth, startServer, TestServer } from "./helpers";

describe("Rate limits", () => {
  let server: TestServer;

  beforeEach(async () => {
    server = await startServer();
  });
  afterEach(() => server.stop());

  const publish = (headers: Record<string, string>) =>
    server.api
      .post("/api/notifications")
      .set(headers)
      .send({ channel: "test.rate", message: "x" })
      .then(response => response.status);

  it("should accept 200 writes in a minute with a valid API key", async () => {
    const statuses = new Set<number>();
    for (let i = 0; i < 200; i++) {
      statuses.add(await publish(auth));
    }
    expect([...statuses]).toEqual([200]);
  });

  it("should limit requests with a wrong API key", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 101; i++) {
      statuses.push(await publish({ "X-API-Key": "wrong" }));
    }
    expect(statuses.slice(0, 100).every(status => status === 401)).toBe(true);
    expect(statuses[100]).toBe(429);
    // A valid key still works from the same address.
    expect(await publish(auth)).toBe(200);
  });

  it("should limit invalid JSON without an API key", async () => {
    const statuses = new Set<number>();
    for (let i = 0; i < 101; i++) {
      const response = await server.api
        .post("/api/notifications")
        .set("Content-Type", "application/json")
        .send("{invalid");
      statuses.add(response.status);
    }
    expect([...statuses]).toEqual([401, 429]);
  });

  it("should limit writes when the server runs without an API key", async () => {
    await server.stop();
    server = await startServer({ apiKey: undefined });
    const statuses: number[] = [];
    for (let i = 0; i < 31; i++) {
      statuses.push(await publish({}));
    }
    expect(statuses[29]).toBe(200);
    expect(statuses[30]).toBe(429);
  });
});
