import { parseCorsOrigins, parseTrustProxy } from "../config";

describe("CORS Configuration", () => {
  describe("parseCorsOrigins", () => {
    it("should return true for wildcard", () => {
      expect(parseCorsOrigins("*")).toBe(true);
      expect(parseCorsOrigins("")).toBe(true);
    });

    it("should parse single origin", () => {
      const result = parseCorsOrigins("http://localhost:3000");
      expect(result).toEqual(["http://localhost:3000"]);
    });

    it("should parse multiple origins", () => {
      const result = parseCorsOrigins("http://localhost:3000,https://app.example.com");
      expect(result).toEqual(["http://localhost:3000", "https://app.example.com"]);
    });

    it("should handle whitespace around origins", () => {
      const result = parseCorsOrigins(
        " http://localhost:3000 , https://app.example.com , https://admin.example.com "
      );
      expect(result).toEqual([
        "http://localhost:3000",
        "https://app.example.com",
        "https://admin.example.com",
      ]);
    });

    it("should filter out empty origins", () => {
      const result = parseCorsOrigins("http://localhost:3000,,https://app.example.com,");
      expect(result).toEqual(["http://localhost:3000", "https://app.example.com"]);
    });

    it("should handle multiple origins with various protocols", () => {
      const result = parseCorsOrigins(
        "http://localhost:3000,https://staging.example.com:8080,ws://localhost:8080"
      );
      expect(result).toEqual([
        "http://localhost:3000",
        "https://staging.example.com:8080",
        "ws://localhost:8080",
      ]);
    });
  });
});

describe("parseTrustProxy", () => {
  it.each([
    [undefined, undefined],
    ["", undefined],
    ["1", 1],
    ["10.0.0.0/8", "10.0.0.0/8"],
    ["loopback, 172.16.0.0/12", "loopback, 172.16.0.0/12"],
  ])("should parse %s", (value, expected) => {
    expect(parseTrustProxy(value)).toBe(expected);
  });
});
