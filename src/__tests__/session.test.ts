import jwt from "jsonwebtoken";
import { SessionService } from "../services/session.service";

describe("SessionService", () => {
  let sessions: SessionService;

  beforeEach(() => {
    jest.useFakeTimers();
    sessions = new SessionService(60);
  });
  afterEach(() => jest.useRealTimers());

  it("should exchange a token for its session once", () => {
    const { token, clientId, expiresIn } = sessions.create(["a", "b", "a"], "group");
    expect(expiresIn).toBe(60);
    expect(sessions.consume(token)).toEqual({ clientId, channels: ["a", "b"], group: "group" });
    expect(sessions.consume(token)).toBeUndefined();
  });

  it("should give every session its own client ID", () => {
    expect(sessions.create(["a"]).clientId).not.toBe(sessions.create(["a"]).clientId);
  });

  it("should keep channels and group out of the token", () => {
    const { token, clientId } = sessions.create(["a"], "group");
    expect(jwt.decode(token)).toEqual({
      sub: clientId,
      iat: expect.any(Number),
      exp: expect.any(Number),
    });
  });

  it("should refuse an expired token", () => {
    const { token } = sessions.create(["a"]);
    jest.advanceTimersByTime(61_000);
    expect(sessions.consume(token)).toBeUndefined();
  });

  it("should accept a token shortly before it expires", () => {
    const { token } = sessions.create(["a"]);
    jest.advanceTimersByTime(58_000);
    expect(sessions.consume(token)).toBeDefined();
  });

  it("should refuse forged tokens", () => {
    const { clientId, token } = sessions.create(["a"]);
    const [header, payload] = token.split(".");
    const forged = [
      jwt.sign({}, "another-secret", { subject: clientId, expiresIn: 60 }),
      jwt.sign({}, "", { subject: clientId, expiresIn: 60, algorithm: "none" }),
      `${header}.${payload}.`,
      new SessionService(60).create(["a"]).token,
      "nonsense",
      "",
    ];
    for (const value of forged) {
      expect(sessions.consume(value)).toBeUndefined();
    }
    // None of the attempts used up the real one.
    expect(sessions.consume(token)).toBeDefined();
  });

  it("should forget expired sessions", () => {
    sessions.create(["a"]);
    jest.advanceTimersByTime(61_000);
    sessions.create(["a"]);
    expect(sessions.size).toBe(1);
  });

  it("should remove unused sessions by client and by group", () => {
    const one = sessions.create(["a"], "g1");
    const two = sessions.create(["a"], "g1");
    const three = sessions.create(["a"], "g2");
    const four = sessions.create(["a"]);
    sessions.removeGroup("g1");
    sessions.remove(four.clientId);
    expect(sessions.consume(one.token)).toBeUndefined();
    expect(sessions.consume(two.token)).toBeUndefined();
    expect(sessions.consume(four.token)).toBeUndefined();
    expect(sessions.consume(three.token)).toBeDefined();
  });
});
