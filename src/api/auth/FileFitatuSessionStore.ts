import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { logger } from "../../logger.ts";
import { FitatuAuthSession } from "./FitatuAuthSession.ts";
import type { FitatuSessionStore } from "./FitatuSessionStore.ts";

const STORED_SESSION_VERSION = 1;

const storedSessionSchema = z.object({
	version: z.literal(STORED_SESSION_VERSION),
	account: z.string().min(1),
	token: z.string().min(1),
	refreshToken: z.string().min(1).optional(),
	fitatuUserId: z.string().min(1),
});

/**
 * Keeps the Fitatu session in a local file so that short-lived server processes (one container per MCP call)
 * reuse one login instead of logging in on every start. The file holds access and refresh tokens: it is written
 * with owner-only permissions and its contents are never logged.
 */
export class FileFitatuSessionStore implements FitatuSessionStore {
	private readonly filePath: string;

	public constructor(filePath: string) {
		this.filePath = filePath;
	}

	public load(username: string): FitatuAuthSession | undefined {
		let raw: string;
		try {
			raw = readFileSync(this.filePath, "utf8");
		} catch {
			return undefined;
		}

		try {
			const parsed = storedSessionSchema.safeParse(JSON.parse(raw));
			if (!parsed.success) {
				logger.warn("Ignoring an unreadable stored Fitatu session");
				return undefined;
			}
			if (parsed.data.account !== accountKey(username)) {
				return undefined;
			}
			return new FitatuAuthSession(parsed.data.token, parsed.data.fitatuUserId, parsed.data.refreshToken);
		} catch {
			logger.warn("Ignoring an unreadable stored Fitatu session");
			return undefined;
		}
	}

	public save(username: string, session: FitatuAuthSession): void {
		const temporaryPath = `${this.filePath}.${process.pid}.tmp`;
		try {
			mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
			writeFileSync(
				temporaryPath,
				JSON.stringify({
					version: STORED_SESSION_VERSION,
					account: accountKey(username),
					token: session.token,
					refreshToken: session.refreshToken,
					fitatuUserId: session.fitatuUserId,
					savedAt: new Date().toISOString(),
				}),
				{ mode: 0o600 },
			);
			renameSync(temporaryPath, this.filePath);
		} catch (error) {
			try {
				rmSync(temporaryPath, { force: true });
			} catch {
				// The temporary file is best-effort cleanup; the store stays optional.
			}
			logger.warn(
				{ errorName: error instanceof Error ? error.name : "unknown" },
				"Unable to store the Fitatu session",
			);
		}
	}

	public clear(): void {
		try {
			rmSync(this.filePath, { force: true });
		} catch (error) {
			logger.warn(
				{ errorName: error instanceof Error ? error.name : "unknown" },
				"Unable to remove the stored Fitatu session",
			);
		}
	}
}

function accountKey(username: string): string {
	return createHash("sha256").update(username.trim().toLowerCase()).digest("hex");
}
