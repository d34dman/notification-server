import { MessageLog } from "../services/message-log.service";

describe("MessageLog", () => {
  const notification = (message: string, timestamp = Date.now()) => ({
    id: message,
    channel: "a",
    message,
    timestamp,
  });
  const texts = (log: MessageLog, cursor: string) =>
    log.getMissed(cursor, ["a"])?.map(entry => JSON.parse(entry).data.message);

  afterEach(() => jest.useRealTimers());

  it("should not know anything about messages that are too old", () => {
    jest.useFakeTimers();
    const log = new MessageLog();
    const start = log.cursor;
    log.add(notification("1"));
    jest.advanceTimersByTime(4 * 60 * 1000);
    const later = log.cursor;
    log.add(notification("2"));
    expect(texts(log, start)).toEqual(["1", "2"]);
    jest.advanceTimersByTime(2 * 60 * 1000);
    expect(texts(log, start)).toBeUndefined();
    expect(texts(log, later)).toEqual(["2"]);
    jest.advanceTimersByTime(60 * 60 * 1000);
    expect(texts(log, log.cursor)).toEqual([]);
  });

  it("should keep a limited number of messages and characters", () => {
    const log = new MessageLog();
    const start = log.cursor;
    for (let i = 0; i < 1000; i++) log.add({ ...notification("x"), channel: "b" });
    expect(texts(log, start)).toEqual([]);
    log.add(notification("x"));
    expect(texts(log, start)).toBeUndefined();

    const big = new MessageLog();
    const bigStart = big.cursor;
    for (let i = 0; i < 10; i++) {
      big.add({ ...notification("x".repeat(1024 * 1024)), channel: "b" });
    }
    expect(texts(big, bigStart)).toEqual([]);
    big.add(notification("x"));
    expect(texts(big, bigStart)).toBeUndefined();
  });

  it("should not return too many characters", () => {
    const log = new MessageLog();
    const start = log.cursor;
    for (let i = 0; i < 256; i++) log.add({ ...notification("x".repeat(1024)), channel: "b" });
    log.add(notification("x".repeat(256 * 1024)));
    expect(texts(log, start)).toHaveLength(1);
    log.add(notification("x"));
    expect(texts(log, start)).toBeUndefined();
  });

  it("should not accept cursors of another process", () => {
    expect(texts(new MessageLog(), new MessageLog().cursor)).toBeUndefined();
  });
});
