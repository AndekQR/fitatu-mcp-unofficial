import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpHttpServer, type McpHttpServerOptions } from "../../src/McpHttpServer.ts";

const HEADERS = { accept: "application/json, text/event-stream", "content-type": "application/json" };
const cleanups: Array<() => Promise<void>> = [];

async function start(options: Omit<McpHttpServerOptions, "createServer">) {
	const httpServer = new McpHttpServer({
		createServer: () => new McpServer({ name: "expiry-test", version: "1.0.0" }),
		...options,
	});
	const listener = httpServer.app.listen(0, "127.0.0.1");
	await once(listener, "listening");
	const url = `http://127.0.0.1:${(listener.address() as AddressInfo).port}/mcp`;
	cleanups.push(async () => {
		await httpServer.closeSessions();
		listener.closeAllConnections();
		listener.close();
	});

	const initialize = (): Promise<string> =>
		new Promise((resolve, reject) => {
			const outgoing = httpRequest(url, { method: "POST", headers: HEADERS }, (response) => {
				response.resume();
				response.on("end", () => resolve(String(response.headers["mcp-session-id"] ?? "")));
			});
			outgoing.on("error", reject);
			outgoing.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "initialize",
					params: {
						protocolVersion: LATEST_PROTOCOL_VERSION,
						capabilities: {},
						clientInfo: { name: "expiry-test", version: "1.0.0" },
					},
				}),
			);
		});

	return { httpServer, url, initialize };
}

afterEach(async () => {
	await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

describe("McpHttpServer session expiry", () => {
	it("closes sessions that were abandoned without DELETE", async () => {
		const { httpServer, initialize } = await start({ sessionIdleTimeoutMs: 50, sweepIntervalMs: 10 });

		await initialize();
		await initialize();

		await vi.waitFor(() => expect(httpServer.activeSessionCount).toBe(0));
	});

	it("keeps a session with an open stream and closes it after the stream ends", async () => {
		const { httpServer, url, initialize } = await start({ sessionIdleTimeoutMs: 100, sweepIntervalMs: 10 });
		const sessionId = await initialize();
		const stream = httpRequest(url, { headers: { ...HEADERS, "mcp-session-id": sessionId } });
		stream.on("error", () => undefined);
		stream.end();
		await once(stream, "response");

		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(httpServer.activeSessionCount).toBe(1);

		stream.destroy();
		await vi.waitFor(() => expect(httpServer.activeSessionCount).toBe(0));
	});

	it("drops the least recently used session when the limit is exceeded", async () => {
		const { httpServer, initialize } = await start({ maxSessions: 2 });

		await initialize();
		await initialize();
		await initialize();

		expect(httpServer.activeSessionCount).toBe(2);
	});
});
