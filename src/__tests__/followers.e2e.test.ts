import WebSocket from "ws";
import { auth, startServer, TestServer, uniqueChannel } from "./helpers";

interface Message {
  type: string;
  expiresIn?: number;
  resumed?: boolean;
  cursor?: string;
  within?: number;
  data?: { message: string };
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe("Catching up and removing followers", () => {
  let server: TestServer;
  let channel: string;
  const sockets: WebSocket[] = [];

  beforeEach(async () => {
    server = await startServer();
    channel = uniqueChannel();
  });
  afterEach(() => {
    sockets.splice(0).forEach(ws => ws.terminate());
    return server.stop();
  });

  const createSession = async (channels: string[], data = {}) =>
    (
      await server.api
        .post("/api/sessions")
        .set(auth)
        .send({ channels, ...data })
        .expect(201)
    ).body;
  const open = async (token: string, cursor?: unknown) => {
    const ws = new WebSocket(server.wsUrl);
    sockets.push(ws);
    const messages: Message[] = [];
    ws.on("message", data => messages.push(JSON.parse(data.toString())));
    const closed = new Promise<number>(resolve => ws.on("close", resolve));
    await new Promise(resolve => ws.on("open", resolve));
    ws.send(JSON.stringify({ type: "auth", token, cursor }));
    await sleep(50);
    return { ws, messages, closed, texts: () => messages.slice(1).map(m => m.data?.message) };
  };
  const connect = async (channels: string[], cursor?: unknown) =>
    open((await createSession(channels)).token, cursor);
  const publish = async (message: string, to = channel) => {
    await server.api
      .post("/api/notifications")
      .set(auth)
      .send({ channel: to, message })
      .expect(200);
  };
  const recheck = async (target: object) =>
    (await server.api.post("/api/recheck").set(auth).send(target).expect(200)).body
      .closedConnections;

  describe("Catching up", () => {
    it("should send what was missed, once and in order", async () => {
      const first = await connect([channel]);
      await publish("seen");
      await sleep(20);
      first.ws.terminate();
      await publish("missed 1");
      await publish("not mine", uniqueChannel());
      await publish("missed 2");

      const second = await connect([channel], first.messages[1].cursor);
      expect(second.messages[0]).toMatchObject({ resumed: true });
      expect(second.texts()).toEqual(["missed 1", "missed 2"]);
      await publish("live");
      await sleep(20);
      expect(second.texts()).toEqual(["missed 1", "missed 2", "live"]);

      // If the connection breaks before the missed messages arrive, the cursor of
      // the first answer still leads to them.
      const third = await connect([channel], second.messages[0].cursor);
      expect(third.texts()).toEqual(["missed 1", "missed 2", "live"]);
      const last = await connect([channel], third.messages[3].cursor);
      expect(last.messages).toEqual([expect.objectContaining({ resumed: true })]);
    });

    it("should only send channels of the new session", async () => {
      const other = uniqueChannel();
      const first = await connect([channel, other]);
      first.ws.terminate();
      await publish("no longer allowed");
      await publish("allowed", other);
      const second = await connect([other], first.messages[0].cursor);
      expect(second.texts()).toEqual(["allowed"]);
    });

    it("should say so when it does not know what was missed", async () => {
      const first = await connect([channel]);
      const id = first.messages[0].cursor?.split("-")[0];
      for (const cursor of ["abc-0", `${id}-99`, `${id}--1`, "", null, 7, {}, [`${id}-0`, 1]]) {
        const { messages } = await connect([channel], cursor);
        expect(messages).toEqual([expect.objectContaining({ resumed: false })]);
        expect(messages[0].cursor).toBe(first.messages[0].cursor);
      }
    });

    it("should survive cursors that cannot be converted to a string", async () => {
      const bystander = await connect([channel]);
      const { messages } = await connect([channel], { toString: 1, valueOf: 1 });
      expect(messages).toEqual([expect.objectContaining({ resumed: false })]);
      expect(bystander.ws.readyState).toBe(WebSocket.OPEN);
    });

    it("should not send more than 256 KB", async () => {
      const first = await connect([channel]);
      const { cursor } = first.messages[0];
      for (let i = 0; i < 4; i++) await publish("x".repeat(64 * 1024));
      expect((await connect([channel], cursor)).texts()).toHaveLength(4);
      await publish("x");
      const { messages } = await connect([channel], cursor);
      expect(messages).toEqual([expect.objectContaining({ resumed: false })]);
    });

    it("should not send more than 100 messages", async () => {
      const first = await connect([channel]);
      for (let i = 0; i < 100; i++) await publish(`${i}`);
      const { cursor } = first.messages[0];
      expect((await connect([channel], cursor)).texts()).toHaveLength(100);
      await publish("one more");
      const { messages } = await connect([channel], cursor);
      expect(messages).toEqual([expect.objectContaining({ resumed: false })]);
    });
  });

  describe("POST /api/recheck", () => {
    it("should close the connections of the channel only", async () => {
      const other = uniqueChannel();
      const follower = await connect([other, channel]);
      const bystander = await connect([other]);
      const unused = await createSession([channel]);
      expect(await recheck({ channel })).toBe(1);
      expect(await follower.closed).toBe(4003);
      expect(follower.messages[1]).toEqual({ type: "recheck", within: 1 });
      expect(bystander.ws.readyState).toBe(WebSocket.OPEN);
      expect(bystander.messages).toHaveLength(1);
      expect(await (await open(unused.token)).closed).toBe(4001);
      expect(await recheck({ channel })).toBe(0);
    });

    it("should close all connections of a user only", async () => {
      const user = channel;
      const tabs = [];
      for (const group of ["a", "b"]) {
        tabs.push(await open((await createSession([channel], { user, group })).token));
      }
      const bystander = await open((await createSession([channel], { user: "2" })).token);
      const unused = await createSession([channel], { user });
      expect(await recheck({ user })).toBe(2);
      for (const tab of tabs) expect(await tab.closed).toBe(4003);
      expect(bystander.ws.readyState).toBe(WebSocket.OPEN);
      expect(await (await open(unused.token)).closed).toBe(4001);
    });

    it("should let many clients come back over a longer time", async () => {
      const followers = [];
      for (let i = 0; i < 51; i++) {
        const { token } = await createSession([channel]);
        followers.push(open(token));
      }
      const [first] = await Promise.all(followers);
      expect(await recheck({ channel })).toBe(51);
      await first.closed;
      expect(first.messages[1]).toEqual({ type: "recheck", within: 2 });
    });

    it("should spread several rechecks together", async () => {
      const channels = Array.from({ length: 4 }, uniqueChannel);
      const followers = [];
      for (let i = 0; i < 80; i++) {
        followers.push(open((await createSession([channels[i % 4]])).token));
      }
      const all = await Promise.all(followers);
      for (const name of channels) await recheck({ channel: name });
      await Promise.all(all.map(({ closed }) => closed));
      expect(all.slice(0, 4).map(({ messages }) => messages[1].within)).toEqual([1, 1, 2, 2]);
    });

    it("should refuse an access check that is too old to know", async () => {
      const send = (accessAge: number) =>
        server.api
          .post("/api/sessions")
          .set(auth)
          .send({ channels: [channel], accessAge });
      await send(58).expect(201);
      await send(59).expect(409);
    });

    it("should refuse sessions whose access was checked before", async () => {
      for (const target of [{ channel }, { user: "7" }]) {
        await recheck(target);
        const send = (accessAge: number) =>
          server.api
            .post("/api/sessions")
            .set(auth)
            .send({ channels: [channel], user: "7", accessAge });
        await sleep(300);
        await send(5).expect(409);
        // One second is added for the way to the server.
        await send(0).expect(409);
        await sleep(1100);
        await send(5).expect(409);
        const { token } = (await send(0).expect(201)).body;
        expect((await open(token)).messages[0].expiresIn).toBe(900);
      }
    });

    it("should check sessions soon if the backend does not tell their age", async () => {
      await recheck({ channel });
      expect((await connect([channel])).messages[0].expiresIn).toBe(30);
      expect((await connect([uniqueChannel()])).messages[0].expiresIn).toBe(900);
    });

    it("should refuse invalid requests", async () => {
      const follower = await connect([`${channel}/a`]);
      for (const body of [
        {},
        { channel: "a:b" },
        { user: "" },
        { user: 1 },
        { channel, user: "1" },
      ]) {
        await server.api.post("/api/recheck").set(auth).send(body).expect(400);
      }
      await server.api.post("/api/recheck").send({ channel }).expect(401);
      for (const data of [{ user: "a b" }, { accessAge: -1 }, { accessAge: "1" }]) {
        await server.api
          .post("/api/sessions")
          .set(auth)
          .send({ channels: [channel], ...data })
          .expect(400);
      }
      expect(await recheck({ channel: `${channel}/a` })).toBe(1);
      expect(await follower.closed).toBe(4003);
    });
  });
});

describe("Connections per IP address", () => {
  const status = (server: TestServer, forwardedFor?: string) =>
    new Promise<{ status?: number; ws: WebSocket }>(resolve => {
      const headers = forwardedFor ? { "X-Forwarded-For": forwardedFor } : undefined;
      const ws = new WebSocket(server.wsUrl, { headers });
      ws.on("open", () => resolve({ status: 101, ws }));
      ws.on("unexpected-response", (_req, res) => resolve({ status: res.statusCode, ws }));
    });

  it("should count connections without a token, too, and free their places", async () => {
    const server = await startServer({ maxConnectionsPerIp: 2 });
    const first = await status(server);
    expect(first.status).toBe(101);
    expect((await status(server)).status).toBe(101);
    // Without TRUST_PROXY the header must not help.
    expect((await status(server, "203.0.113.1")).status).toBe(429);
    first.ws.terminate();
    await sleep(50);
    expect((await status(server)).status).toBe(101);
    await server.stop();
  });

  it("should tell clients behind a trusted proxy apart", async () => {
    const server = await startServer({ maxConnectionsPerIp: 1, trustProxy: 1 });
    expect((await status(server, "203.0.113.1")).status).toBe(101);
    expect((await status(server, "203.0.113.1")).status).toBe(429);
    // Only the address that the proxy added counts, not what the client claims.
    expect((await status(server, "198.51.100.7, 203.0.113.1")).status).toBe(429);
    expect((await status(server, "203.0.113.2")).status).toBe(101);
    // One IPv6 user has a whole network.
    expect((await status(server, "2001:db8:1:1::1")).status).toBe(101);
    expect((await status(server, "2001:db8:1:1::2")).status).toBe(429);
    await server.stop();
  });

  it("should not limit anything by default", async () => {
    const server = await startServer();
    for (let i = 0; i < 20; i++) expect((await status(server)).status).toBe(101);
    await server.stop();
  });
});
