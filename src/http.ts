#!/usr/bin/env node
/**
 * Streamable HTTP entry point: exposes the same tools/resources/prompts as
 * src/index.ts but over a `/mcp` HTTP endpoint, so the server can be
 * deployed and reached by URL (e.g. `{ "type": "remote", "url": "https://.../mcp" }`).
 *
 * Runs in stateless mode (a fresh server+transport per request): this MCP
 * only serves read-only documentation, so there is no session state worth
 * keeping between calls, and it keeps the implementation simple and safe
 * (no session map to leak memory or to attack).
 */
import { realpathSync } from "node:fs";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createServer } from "./server.js";

const PORT = Number(process.env.PORT) || 3000;
export const MAX_BODY_BYTES = 1_000_000; // 1 MB: generous for MCP JSON-RPC requests, small enough to avoid abuse.

class PayloadTooLargeError extends Error {
  constructor() {
    super("Request body too large");
  }
}

class RequestAbortedError extends Error {
  constructor() {
    super("Request aborted");
  }
}

function sendJsonRpcError(
  res: ServerResponse,
  status: number,
  message: string,
  code = -32000,
  extraHeaders: Record<string, string> = {}
): void {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  res.writeHead(status, { "Content-Type": "application/json", ...extraHeaders });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }));
}

function readJsonBody(req: IncomingMessage, maxBodyBytes: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const rawContentLength = req.headers["content-length"];
    const contentLength = rawContentLength !== undefined ? Number(rawContentLength) : NaN;
    if (Number.isFinite(contentLength) && contentLength > maxBodyBytes) {
      req.pause();
      req.on("error", () => undefined);
      reject(new PayloadTooLargeError());
      return;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const cleanup = () => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("close", onClose);
    };

    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBodyBytes) {
        settled = true;
        cleanup();
        req.pause();
        req.on("error", () => undefined);
        reject(new PayloadTooLargeError());
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (total === 0) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks, total).toString("utf8")));
      } catch (error) {
        reject(error);
      }
    };

    const onError = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const onClose = () => {
      if (settled) return;
      if (!req.complete) {
        settled = true;
        cleanup();
        reject(new RequestAbortedError());
      }
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("close", onClose);
  });
}

async function handleMcpPost(req: IncomingMessage, res: ServerResponse, maxBodyBytes: number): Promise<void> {
  let body: unknown;
  try {
    body = await readJsonBody(req, maxBodyBytes);
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      // Close the connection so unread body bytes cannot desynchronize HTTP/1.1 keep-alive.
      sendJsonRpcError(res, 413, "Payload Too Large: Request body too large", -32000, { Connection: "close" });
      return;
    }
    if (error instanceof RequestAbortedError) {
      return;
    }
    if (error instanceof SyntaxError) {
      sendJsonRpcError(res, 400, "Parse error: Invalid JSON", -32700);
      return;
    }
    sendJsonRpcError(res, 400, "Bad Request: Failed to read request body");
    return;
  }

  const server = createServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });

  res.on("close", () => {
    transport.close().catch(() => undefined);
    server.close().catch(() => undefined);
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch (error) {
    console.error("[mapicgc-mcp] Error handling MCP request:", error);
    sendJsonRpcError(res, 500, "Internal server error");
  }
}

export function createMcpHttpServer(options: { maxBodyBytes?: number } = {}): HttpServer {
  const maxBodyBytes = options.maxBodyBytes ?? MAX_BODY_BYTES;

  return createHttpServer((req, res) => {
    const rawUrl = req.url ?? "";
    const queryIndex = rawUrl.indexOf("?");
    const pathname = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
    if (pathname !== "/mcp") {
      res.writeHead(404, { "Content-Type": "text/plain" }).end("Not found");
      return;
    }

    if (req.method === "POST") {
      void handleMcpPost(req, res, maxBodyBytes);
      return;
    }

    // Stateless mode: GET (SSE streams) and DELETE (session termination) are not supported.
    sendJsonRpcError(res, 405, "Method not allowed. This server runs in stateless mode (POST only).", -32000, {
      Allow: "POST",
    });
  });
}

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(path.resolve(process.argv[1]));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const httpServer = createMcpHttpServer();
  httpServer.listen(PORT, () => {
    console.error(`[mapicgc-mcp] Servidor MCP (Streamable HTTP) escoltant a http://localhost:${PORT}/mcp`);
  });

  process.on("SIGINT", () => {
    httpServer.close(() => process.exit(0));
  });
}
