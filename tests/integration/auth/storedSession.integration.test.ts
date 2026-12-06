import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FitatuCredentials } from "../../../src/api/auth/FitatuCredentials.ts";
import { readJwtExpiryMs } from "../../../src/api/auth/FitatuJwtClaims.ts";
import { getFitatuMobileClientProfile } from "../../../src/config.ts";
import { IntegrationTestCredentialsProvider } from "../helpers/IntegrationTestCredentialsProvider.ts";

const credentials = IntegrationTestCredentialsProvider.fromEnvironment().getCredentials();

describe.sequential("Fitatu stored session integration", () => {
	let directory: string | undefined;

	afterEach(() => {
		vi.useRealTimers();
		if (directory) {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("renews an expiring stored session with its refresh token in a new process", async () => {
		directory = mkdtempSync(join(tmpdir(), "fitatu-session-"));
		const sessionFile = join(directory, "session.json");

		const firstProcess = await startProcess(sessionFile);
		const initialSession = await firstProcess.client.getSession();
		expect(firstProcess.paths).toEqual(["/login"]);

		const expiresAtMs = readJwtExpiryMs(initialSession.token);
		if (expiresAtMs === undefined) {
			throw new Error("Expected the Fitatu access token to carry an expiry");
		}
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(expiresAtMs - 60_000);

		const secondProcess = await startProcess(sessionFile);
		const renewedSession = await secondProcess.client.getSession();

		expect(secondProcess.paths).toEqual(["/token/refresh"]);
		expect(renewedSession.fitatuUserId).toBe(initialSession.fitatuUserId);

		vi.useRealTimers();
		const thirdProcess = await startProcess(sessionFile);
		const reusedSession = await thirdProcess.client.getSession();

		expect(thirdProcess.paths).toEqual([]);
		// Compared as a boolean so that a failure does not print the tokens.
		expect(reusedSession.token === renewedSession.token).toBe(true);
	});
});

async function startProcess(sessionFile: string) {
	vi.resetModules();
	const { FitatuAuthClient } = await import("../../../src/api/auth/FitatuAuthClient.ts");
	const { FileFitatuSessionStore } = await import("../../../src/api/auth/FileFitatuSessionStore.ts");
	const paths: string[] = [];
	const fetchFn: typeof fetch = (input, init) => {
		const url = input instanceof Request ? input.url : input.toString();
		paths.push(new URL(url).pathname.replace(/^\/api/, ""));
		return fetch(input, init);
	};
	const client = FitatuAuthClient.getInstance({
		credentialsProvider: (): FitatuCredentials => credentials,
		mobileClientProfile: getFitatuMobileClientProfile(process.env),
		sessionStore: new FileFitatuSessionStore(sessionFile),
		fetchFn,
	});
	return { client, paths };
}
