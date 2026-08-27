import { describe, expect, it } from "vitest";
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  InsecureTransportError,
  MissingCredentialError,
  MissingMcpUrlError,
  resolveConfig,
} from "./config.js";

const baseEnv = { KNOWHOW_API_KEY: "test-key" };

describe("resolveConfig", () => {
  it("resolves --mcp-url and KNOWHOW_API_KEY with the default timeout", () => {
    const config = resolveConfig({ mcpUrl: "https://mcp.example.com" }, baseEnv);
    expect(config.mcpUrl.toString()).toBe("https://mcp.example.com/");
    expect(config.apiKey).toBe("test-key");
    expect(config.timeoutMs).toBe(DEFAULT_REQUEST_TIMEOUT_MS);
  });

  it("falls back to KNOWHOW_MCP_URL when no --mcp-url flag is given", () => {
    const config = resolveConfig({}, { ...baseEnv, KNOWHOW_MCP_URL: "https://env.example.com" });
    expect(config.mcpUrl.hostname).toBe("env.example.com");
  });

  it("prefers the --mcp-url flag over KNOWHOW_MCP_URL when both are given", () => {
    const config = resolveConfig(
      { mcpUrl: "https://flag.example.com" },
      { ...baseEnv, KNOWHOW_MCP_URL: "https://env.example.com" },
    );
    expect(config.mcpUrl.hostname).toBe("flag.example.com");
  });

  it("falls back to KNOWHOW_AXI_TIMEOUT_MS when no --timeout-ms flag is given", () => {
    const config = resolveConfig(
      { mcpUrl: "https://mcp.example.com" },
      { ...baseEnv, KNOWHOW_AXI_TIMEOUT_MS: "5000" },
    );
    expect(config.timeoutMs).toBe(5000);
  });

  it("prefers the --timeout-ms flag over KNOWHOW_AXI_TIMEOUT_MS when both are given", () => {
    const config = resolveConfig(
      { mcpUrl: "https://mcp.example.com", timeoutMs: "1000" },
      { ...baseEnv, KNOWHOW_AXI_TIMEOUT_MS: "5000" },
    );
    expect(config.timeoutMs).toBe(1000);
  });

  it.each(["localhost", "127.0.0.1", "[::1]", "LOCALHOST", "localhost."])(
    "allows plaintext http:// against loopback hostname %s",
    (hostname) => {
      const config = resolveConfig({ mcpUrl: `http://${hostname}:8080` }, baseEnv);
      expect(config.mcpUrl.protocol).toBe("http:");
    },
  );

  it("rejects plaintext http:// against a non-loopback host", () => {
    expect(() => resolveConfig({ mcpUrl: "http://mcp.example.com" }, baseEnv)).toThrow(InsecureTransportError);
  });

  it("allows https:// against a non-loopback host", () => {
    const config = resolveConfig({ mcpUrl: "https://mcp.example.com" }, baseEnv);
    expect(config.mcpUrl.protocol).toBe("https:");
  });

  it("throws MissingMcpUrlError when neither --mcp-url nor KNOWHOW_MCP_URL is given", () => {
    expect(() => resolveConfig({}, baseEnv)).toThrow(MissingMcpUrlError);
  });

  it("throws MissingCredentialError when KNOWHOW_API_KEY is missing", () => {
    expect(() => resolveConfig({ mcpUrl: "https://mcp.example.com" }, {})).toThrow(MissingCredentialError);
  });
});
