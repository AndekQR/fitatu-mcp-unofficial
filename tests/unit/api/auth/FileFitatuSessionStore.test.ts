import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileFitatuSessionStore } from "../../../../src/api/auth/FileFitatuSessionStore.ts";
import { FitatuAuthSession } from "../../../../src/api/auth/FitatuAuthSession.ts";

describe("FileFitatuSessionStore", () => {
	let directory: string | undefined;

	afterEach(() => {
		if (directory) {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("stores the session with owner-only permissions and leaves no temporary file", () => {
		directory = mkdtempSync(join(tmpdir(), "fitatu-session-"));
		const filePath = join(directory, "session.json");
		const store = new FileFitatuSessionStore(filePath);
		const session = new FitatuAuthSession("token-1", "user-1", "refresh-1");

		store.save("test@example.invalid", session);
		store.save("test@example.invalid", session);

		expect(store.load("test@example.invalid")).toEqual(session);
		expect(store.load("other@example.invalid")).toBeUndefined();
		expect(readdirSync(directory)).toEqual(["session.json"]);
		expect(statSync(filePath).mode & 0o777).toBe(0o600);
	});
});
