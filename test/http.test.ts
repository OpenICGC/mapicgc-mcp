import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http, { type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createMcpHttpServer, MAX_BODY_BYTES } from "../src/http.js";

const MCP_HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
};

function sendRequest(
  port: number,
  options: {
    path: string;
    method: string;
    headers?: http.OutgoingHttpHeaders;
    body?: string;
    agent?: http.Agent;
  }
): Promise<{ status: number | undefined; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: options.path,
        method: options.method,
        headers: options.headers,
        agent: options.agent,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          })
        );
      }
    );
    req.on("error", reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

describe("Streamable HTTP server", () => {
  let server: HttpServer;
  let port: number;

  beforeAll(async () => {
    server = createMcpHttpServer();
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  it("handles valid MCP JSON-RPC POST requests on /mcp and /mcp with query strings", async () => {
    const initBody = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "vitest", version: "1.0.0" },
      },
    });

    const res = await sendRequest(port, {
      path: "/mcp",
      method: "POST",
      headers: MCP_HEADERS,
      body: initBody,
    });
    expect(res.status).toBe(200);
    expect(res.body).toContain("mapicgc-mcp");

    const withQuery = await sendRequest(port, {
      path: "/mcp?client=test",
      method: "POST",
      headers: MCP_HEADERS,
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping", params: {} }),
    });
    expect(withQuery.status).toBe(200);
  });

  it("returns 404 for paths other than exact /mcp", async () => {
    for (const badPath of ["/", "/mcp-other", "/mcp/extra", "//evil.example/mcp"]) {
      const res = await sendRequest(port, { path: badPath, method: "GET" });
      expect(res.status, `Expected 404 for ${badPath}`).toBe(404);
    }
  });

  it("returns 405 with Allow: POST header for non-POST methods on /mcp", async () => {
    for (const method of ["GET", "DELETE"]) {
      const res = await sendRequest(port, { path: "/mcp", method });
      expect(res.status).toBe(405);
      expect(res.headers.allow).toBe("POST");
      const parsed = JSON.parse(res.body);
      expect(parsed.error.code).toBe(-32000);
    }
  });

  it("returns 400 with JSON-RPC -32700 Parse error for malformed JSON", async () => {
    const res = await sendRequest(port, {
      path: "/mcp",
      method: "POST",
      headers: MCP_HEADERS,
      body: "{not valid json",
    });
    expect(res.status).toBe(400);
    const parsed = JSON.parse(res.body);
    expect(parsed.error.code).toBe(-32700);
  });

  it("returns 413 with Connection: close for oversized bodies without poisoning keep-alive", async () => {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    try {
      const oversized = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "ping",
        params: { pad: "x".repeat(MAX_BODY_BYTES + 200_000) },
      });

      const first = await sendRequest(port, {
        path: "/mcp",
        method: "POST",
        headers: { ...MCP_HEADERS, "Content-Length": String(Buffer.byteLength(oversized)) },
        body: oversized,
        agent,
      });
      expect(first.status).toBe(413);
      expect(first.headers.connection).toBe("close");

      const second = await sendRequest(port, {
        path: "/mcp",
        method: "POST",
        headers: MCP_HEADERS,
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping", params: {} }),
        agent,
      });
      expect(second.status).toBe(200);
    } finally {
      agent.destroy();
    }
  });

  it("immediately rejects declared Content-Length above limit with 413", async () => {
    const res = await new Promise<{ status: number | undefined; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
      const timer = setTimeout(() => {
        req.destroy();
        reject(new Error("Timed out waiting for upfront 413 rejection"));
      }, 1000);

      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          path: "/mcp",
          method: "POST",
          headers: { ...MCP_HEADERS, "Content-Length": String(MAX_BODY_BYTES * 5) },
        },
        (res) => {
          res.resume();
          res.on("end", () => {
            clearTimeout(timer);
            resolve({ status: res.statusCode, headers: res.headers });
          });
        }
      );
      req.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      req.write("{");
    });

    expect(res.status).toBe(413);
    expect(res.headers.connection).toBe("close");
  });

  it("returns 413 with Connection: close for oversized chunked bodies without Content-Length", async () => {
    const chunkSize = 100_000;
    const chunkCount = Math.ceil((MAX_BODY_BYTES + 200_000) / chunkSize);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < chunkCount; i++) {
          controller.enqueue(new TextEncoder().encode("a".repeat(chunkSize)));
        }
        controller.close();
      },
    });

    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: MCP_HEADERS,
      body: stream,
      // @ts-expect-error Node undici requires duplex: "half" for streaming request bodies
      duplex: "half",
    });

    expect(res.status).toBe(413);
    expect(res.headers.get("connection")).toBe("close");

    const followUp = await sendRequest(port, {
      path: "/mcp",
      method: "POST",
      headers: MCP_HEADERS,
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping", params: {} }),
    });
    expect(followUp.status).toBe(200);
  });

  it("handles client aborts mid-body without crashing the server", async () => {
    await new Promise<void>((resolve) => {
      const req = http.request({
        host: "127.0.0.1",
        port,
        path: "/mcp",
        method: "POST",
        headers: { ...MCP_HEADERS, "Content-Length": "1000" },
      });
      req.on("error", () => resolve());
      req.write('{"jsonrpc":"2.0"');
      setTimeout(() => {
        req.destroy();
        resolve();
      }, 20);
    });

    const followUp = await sendRequest(port, {
      path: "/mcp",
      method: "POST",
      headers: MCP_HEADERS,
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "ping", params: {} }),
    });
    expect(followUp.status).toBe(200);
  });
});
