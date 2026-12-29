import express, { type Request, type Response } from "express";
import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";

interface McpHttpLogger {
	info(bindings: Record<string, unknown>, message: string): void;
	warn(bindings: Record<string, unknown>, message: string): void;
	error(bindings: Record<string, unknown>, message: string): void;
}

interface ActiveSession {
	readonly server: McpServer;
	readonly transport: StreamableHTTPServerTransport;
	lastUsedAt: number;
	openRequests: number;
}

// Clients that disconnect without DELETE would otherwise keep their server instance forever.
const DEFAULT_SESSION_IDLE_TIMEOUT_MS = 60 * 60 * 1000;
const DEFAULT_SWEEP_INTERVAL_MS = 60 * 1000;
const DEFAULT_MAX_SESSIONS = 50;

export interface McpHttpServerOptions {
	readonly createServer: () => McpServer;
	readonly logger?: McpHttpLogger;
	readonly sessionIdleTimeoutMs?: number;
	readonly sweepIntervalMs?: number;
	readonly maxSessions?: number;
}

const silentLogger: McpHttpLogger = {
	info: () => undefined,
	warn: () => undefined,
	error: () => undefined,
};

export class McpHttpServer {
	public readonly app = express();

	private readonly createServer: () => McpServer;
	private readonly logger: McpHttpLogger;
	private readonly sessions = new Map<string, ActiveSession>();
	private readonly sessionIdleTimeoutMs: number;
	private readonly maxSessions: number;
	private readonly sweepTimer: NodeJS.Timeout;

	public constructor(options: McpHttpServerOptions) {
		this.createServer = options.createServer;
		this.logger = options.logger ?? silentLogger;
		this.sessionIdleTimeoutMs = options.sessionIdleTimeoutMs ?? DEFAULT_SESSION_IDLE_TIMEOUT_MS;
		this.maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
		this.sweepTimer = setInterval(
			() => this.closeIdleSessions(),
			options.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS,
		);
		this.sweepTimer.unref();
		this.app.use(express.json());
		this.app.post("/mcp", (request, response) => this.handlePost(request, response));
		this.app.get("/mcp", (request, response) => this.handleExistingSession(request, response));
		this.app.delete("/mcp", (request, response) => this.handleExistingSession(request, response));
	}

	public get activeSessionCount(): number {
		return this.sessions.size;
	}

	public async closeSessions(): Promise<void> {
		clearInterval(this.sweepTimer);
		const sessions = [...this.sessions.values()];
		await Promise.allSettled(sessions.map(({ server }) => server.close()));
		this.sessions.clear();
		this.logger.info({ sessionCount: sessions.length }, "MCP sessions closed");
	}

	private closeIdleSessions(): void {
		const deadline = Date.now() - this.sessionIdleTimeoutMs;
		for (const [sessionId, session] of this.sessions) {
			if (session.openRequests === 0 && session.lastUsedAt <= deadline) {
				this.evictSession(sessionId, session, "idle");
			}
		}
	}

	private enforceSessionLimit(): void {
		while (this.sessions.size > this.maxSessions) {
			const [sessionId, session] = [...this.sessions].reduce((oldest, entry) =>
				entry[1].lastUsedAt < oldest[1].lastUsedAt ? entry : oldest,
			);
			this.evictSession(sessionId, session, "limit");
		}
	}

	private evictSession(sessionId: string, session: ActiveSession, reason: string): void {
		this.sessions.delete(sessionId);
		this.logger.info({ sessionId, reason }, "MCP session expired");
		void session.server.close().catch(() => undefined);
	}

	private trackRequest(session: ActiveSession, response: Response): void {
		session.openRequests += 1;
		session.lastUsedAt = Date.now();
		response.once("close", () => {
			session.openRequests -= 1;
			session.lastUsedAt = Date.now();
		});
	}

	private async handlePost(request: Request, response: Response): Promise<void> {
		const sessionId = getSessionId(request);
		if (sessionId) {
			await this.handleExistingSession(request, response);
			return;
		}

		if (!isInitializeRequest(request.body)) {
			this.logger.warn({}, "MCP request rejected because no session id was provided");
			writeJsonRpcError(response, 400, -32000, "Mcp-Session-Id header is required");
			return;
		}

		await this.initializeSession(request, response);
	}

	private async initializeSession(request: Request, response: Response): Promise<void> {
		let activeSession: ActiveSession;
		const transport = new StreamableHTTPServerTransport({
			sessionIdGenerator: () => randomUUID(),
			onsessioninitialized: (sessionId) => {
				this.sessions.set(sessionId, activeSession);
				this.logger.info({ sessionId }, "MCP session initialized");
				this.enforceSessionLimit();
			},
		});
		const server = this.createServer();
		activeSession = { server, transport, lastUsedAt: Date.now(), openRequests: 0 };
		this.trackRequest(activeSession, response);

		transport.onclose = () => {
			const sessionId = transport.sessionId;
			if (sessionId && this.sessions.delete(sessionId)) {
				this.logger.info({ sessionId }, "MCP session closed");
			}
		};

		try {
			await server.connect(transport);
			await transport.handleRequest(request, response, request.body);
		} catch (error) {
			await server.close().catch(() => undefined);
			this.handleFailure(response, error);
		}
	}

	private async handleExistingSession(request: Request, response: Response): Promise<void> {
		const sessionId = getSessionId(request);
		if (!sessionId) {
			this.logger.warn({}, "MCP request rejected because no session id was provided");
			writeJsonRpcError(response, 400, -32000, "Mcp-Session-Id header is required");
			return;
		}

		const session = this.sessions.get(sessionId);
		if (!session) {
			this.logger.warn({ sessionId }, "MCP request rejected for an unknown session");
			writeJsonRpcError(response, 404, -32001, "Session not found");
			return;
		}

		this.trackRequest(session, response);
		try {
			await session.transport.handleRequest(request, response, request.body);
		} catch (error) {
			this.handleFailure(response, error);
		}
	}

	private handleFailure(response: Response, error: unknown): void {
		this.logger.error(
			{ errorName: error instanceof Error ? error.name : "UnknownError" },
			"Error handling MCP request",
		);
		if (!response.headersSent) {
			writeJsonRpcError(response, 500, -32603, "Internal server error");
		}
	}
}

function getSessionId(request: Request): string | undefined {
	const value = request.headers["mcp-session-id"];
	return typeof value === "string" && value ? value : undefined;
}

function writeJsonRpcError(response: Response, status: number, code: number, message: string): void {
	response.status(status).json({
		jsonrpc: "2.0",
		error: { code, message },
		id: null,
	});
}
