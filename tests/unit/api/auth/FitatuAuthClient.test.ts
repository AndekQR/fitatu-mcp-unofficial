import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FitatuAuthSession } from "../../../../src/api/auth/FitatuAuthSession.ts";
import type { FitatuSessionStore } from "../../../../src/api/auth/FitatuSessionStore.ts";
import type { FitatuClientError } from "../../../../src/api/fitatuApiClientBase/FitatuClientError.ts";
import { createFetchStub, createJsonResponse } from "../../support/httpTestDouble.ts";

describe("FitatuAuthClient", () => {
	beforeEach(() => {
		vi.resetModules();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("logs in once and reuses the authenticated session", async () => {
		const token = createJwt({ user_id: "user-1" });
		const fetchStub = createFetchStub(createJsonResponse({ token, refresh_token: "refresh-1" }));
		const client = await createAuthClient(fetchStub.fetchFn);

		const firstSession = await client.getSession();
		const secondSession = await client.getSession();
		const { FitatuAuthSession } = await import("../../../../src/api/auth/FitatuAuthSession.ts");

		expect(firstSession).toBeInstanceOf(FitatuAuthSession);
		expect(firstSession).toEqual({ token, refreshToken: "refresh-1", fitatuUserId: "user-1" });
		expect(secondSession).toBe(firstSession);
		expect(fetchStub.calls).toHaveLength(1);
		expect(fetchStub.calls[0]).toMatchObject({
			input: "https://fitatu.test/api/login",
			init: {
				method: "POST",
				body: '{"_username":"test@example.invalid","_password":"secret"}',
			},
		});
	});

	it("shares one login request between concurrent session callers", async () => {
		const token = createJwt({ user_id: "user-1" });
		const fetchStub = createFetchStub(createJsonResponse({ token, refresh_token: "refresh-1" }));
		const client = await createAuthClient(fetchStub.fetchFn);

		const [firstSession, secondSession] = await Promise.all([client.getSession(), client.getSession()]);

		expect(firstSession).toBe(secondSession);
		expect(fetchStub.calls).toHaveLength(1);
	});

	it("does not restore a session when it is cleared during an in-flight login", async () => {
		const firstToken = createJwt({ user_id: "user-1", version: 1 });
		const secondToken = createJwt({ user_id: "user-1", version: 2 });
		let releaseFirstRequest: (() => void) | undefined;
		const firstRequestGate = new Promise<void>((resolve) => {
			releaseFirstRequest = resolve;
		});
		let requestCount = 0;
		const fetchFn: typeof fetch = async () => {
			requestCount += 1;
			if (requestCount === 1) {
				await firstRequestGate;
				return createJsonResponse({ token: firstToken, refresh_token: "refresh-1" });
			}
			return createJsonResponse({ token: secondToken, refresh_token: "refresh-2" });
		};
		const client = await createAuthClient(fetchFn);

		const staleLogin = client.getSession();
		client.clearSession();
		releaseFirstRequest?.();
		await staleLogin;
		const currentSession = await client.getSession();

		expect(currentSession.token).toBe(secondToken);
		expect(requestCount).toBe(2);
	});

	it("rejects a successful login response with an invalid token", async () => {
		const fetchStub = createFetchStub(createJsonResponse({ token: "not-a-jwt", refresh_token: "refresh-1" }));
		const client = await createAuthClient(fetchStub.fetchFn);

		await expect(client.getSession()).rejects.toMatchObject({
			name: "FitatuClientError",
			operation: "auth.login",
			failure: {
				kind: "invalidResponse",
				method: "POST",
				endpointTemplate: "/login",
			},
			attempts: [],
		});
	});

	it("propagates a rejected network request without caching a session", async () => {
		let requestCount = 0;
		const fetchFn: typeof fetch = async () => {
			requestCount += 1;
			throw new Error("network unavailable");
		};
		const client = await createAuthClient(fetchFn);

		await expect(client.getSession()).rejects.toThrow("network unavailable");
		await expect(client.getSession()).rejects.toThrow("network unavailable");
		expect(requestCount).toBe(2);
	});

	it("maps a failed login without exposing sensitive response values", async () => {
		const fetchStub = createFetchStub(
			createJsonResponse(
				{ message: "invalid credentials", token: "upstream-token", email: "person@example.invalid" },
				{ status: 401, statusText: "Unauthorized" },
			),
		);
		const client = await createAuthClient(fetchStub.fetchFn);

		const error = await client.getSession().catch((caught: unknown) => caught);

		expect(error).toMatchObject({
			name: "FitatuClientError",
			message: "Fitatu login failed",
			operation: "auth.login",
			failure: {
				kind: "http",
				method: "POST",
				endpointTemplate: "/login",
				statusCode: 401,
				upstreamMessage: "invalid credentials",
				responseSnippet: '{"message":"invalid credentials","token":"[REDACTED]","email":"[REDACTED]"}',
			},
			attempts: [],
		});
	});

	it("refreshes the access token while preserving session identity", async () => {
		const loginToken = createJwt({ sub: "user-1" });
		const refreshedToken = createJwt({ sub: "user-1", version: 2 });
		const fetchStub = createFetchStub(
			createJsonResponse({ access_token: loginToken, refresh_token: "refresh-1" }),
			createJsonResponse({ access_token: refreshedToken }),
		);
		const client = await createAuthClient(fetchStub.fetchFn);

		await client.getSession();
		const refreshedSession = await client.refreshSession();
		const { FitatuAuthSession } = await import("../../../../src/api/auth/FitatuAuthSession.ts");

		expect(refreshedSession).toBeInstanceOf(FitatuAuthSession);
		expect(refreshedSession).toEqual({
			token: refreshedToken,
			refreshToken: "refresh-1",
			fitatuUserId: "user-1",
		});
		expect(fetchStub.calls[1]).toMatchObject({
			input: "https://fitatu.test/api/token/refresh",
			init: {
				method: "POST",
				body: '{"refresh_token":"refresh-1"}',
			},
		});
	});

	it("clears the session and redacts every upstream error when refresh variants fail", async () => {
		const loginToken = createJwt({ sub: "user-1" });
		const refreshFailure = () =>
			createJsonResponse(
				{ message: "refresh rejected", token: "sensitive-token", user: "sensitive-user" },
				{ status: 401 },
			);
		const fetchStub = createFetchStub(
			createJsonResponse({ token: loginToken, refresh_token: "refresh-1" }),
			refreshFailure(),
			refreshFailure(),
			refreshFailure(),
		);
		const client = await createAuthClient(fetchStub.fetchFn);
		await client.getSession();

		const error = await client.refreshSession().catch((caught: unknown) => caught);
		if (!isFitatuClientError(error)) {
			throw new Error("Expected refreshSession to reject with FitatuClientError");
		}

		expect(error).toMatchObject({
			name: "FitatuClientError",
			message: "Fitatu token refresh failed",
			operation: "auth.refresh",
			failure: {
				kind: "http",
				statusCode: 401,
			},
		});
		expect(error.attempts).toHaveLength(2);
		expect(
			[...error.attempts, error.failure].map((failure) =>
				failure.kind === "http" ? failure.responseSnippet : null,
			),
		).toEqual([
			'{"message":"refresh rejected","token":"[REDACTED]","user":"[REDACTED]"}',
			'{"message":"refresh rejected","token":"[REDACTED]","user":"[REDACTED]"}',
			'{"message":"refresh rejected","token":"[REDACTED]","user":"[REDACTED]"}',
		]);
		expect(fetchStub.calls).toHaveLength(4);
		expect(fetchStub.calls.slice(1).map((call) => call.init?.body)).toEqual([
			'{"refresh_token":"refresh-1"}',
			'{"refreshToken":"refresh-1"}',
			'{"token":"refresh-1"}',
		]);
		await expect(client.refreshSession()).rejects.toMatchObject({
			name: "FitatuClientError",
			message: "Fitatu refresh token is missing",
			operation: "auth.refresh",
			failure: { kind: "authentication" },
			attempts: [],
		});
	});

	it("refreshes a stored session that is about to expire instead of logging in", async () => {
		const { FitatuAuthSession } = await import("../../../../src/api/auth/FitatuAuthSession.ts");
		const store = createSessionStore(
			new FitatuAuthSession(createJwt({ exp: nowInSeconds() + 60 }), "user-1", "refresh-stored"),
		);
		const freshToken = createJwt({ user_id: "user-1", version: 2 });
		const fetchStub = createFetchStub(createJsonResponse({ token: freshToken, refresh_token: "refresh-2" }));
		const client = await createAuthClient(fetchStub.fetchFn, store);

		const session = await client.getSession();

		expect(session).toEqual({ token: freshToken, refreshToken: "refresh-2", fitatuUserId: "user-1" });
		expect(fetchStub.calls).toHaveLength(1);
		expect(fetchStub.calls[0]).toMatchObject({
			input: "https://fitatu.test/api/token/refresh",
			init: { body: '{"refresh_token":"refresh-stored"}' },
		});
		expect(store.saved).toEqual([session]);
	});

	it("refreshes a stored token the upstream rejects after it expired", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const { FitatuAuthSession } = await import("../../../../src/api/auth/FitatuAuthSession.ts");
		const store = createSessionStore(
			new FitatuAuthSession(createJwt({ exp: nowInSeconds() + 3600 }), "user-1", "refresh-stored"),
		);
		const freshToken = createJwt({ user_id: "user-1", version: 2 });
		const fetchStub = createFetchStub(createJsonResponse({ token: freshToken, refresh_token: "refresh-2" }));
		const client = await createAuthClient(fetchStub.fetchFn, store);
		await client.getSession();
		vi.setSystemTime(Date.now() + 3600 * 1000);

		const session = await client.refreshSession();

		expect(session.token).toBe(freshToken);
		expect(fetchStub.calls).toHaveLength(1);
		expect(fetchStub.calls[0]?.input).toBe("https://fitatu.test/api/token/refresh");
		expect(store.saved).toEqual([session]);
	});

	it("logs in without rereading the store when a valid stored token is rejected", async () => {
		const { FitatuAuthSession } = await import("../../../../src/api/auth/FitatuAuthSession.ts");
		// clear() keeps the session, as when removing the file fails.
		const store = createSessionStore(
			new FitatuAuthSession(createJwt({ exp: nowInSeconds() + 3600 }), "user-1", "refresh-stored"),
		);
		const freshToken = createJwt({ user_id: "user-1", version: 2 });
		const fetchStub = createFetchStub(createJsonResponse({ token: freshToken, refresh_token: "refresh-2" }));
		const client = await createAuthClient(fetchStub.fetchFn, store);
		await client.getSession();

		const session = await client.refreshSession();

		expect(session.token).toBe(freshToken);
		expect(fetchStub.calls).toHaveLength(1);
		expect(fetchStub.calls[0]?.input).toBe("https://fitatu.test/api/login");
		expect(store.loadCount).toBe(1);
		expect(store.clearCount).toBe(1);
		expect(store.saved).toEqual([session]);
	});
});

async function createAuthClient(fetchFn: typeof fetch, sessionStore?: FitatuSessionStore) {
	const { FitatuAuthClient } = await import("../../../../src/api/auth/FitatuAuthClient.ts");
	return FitatuAuthClient.getInstance({
		baseUrl: "https://fitatu.test/api",
		fetchFn,
		credentialsProvider: () => ({ username: "test@example.invalid", password: "secret" }),
		sessionStore,
	});
}

function createSessionStore(storedSession: FitatuAuthSession) {
	const store = {
		saved: [] as FitatuAuthSession[],
		loadCount: 0,
		clearCount: 0,
		load: () => {
			store.loadCount += 1;
			return storedSession;
		},
		save: (_username: string, session: FitatuAuthSession) => {
			store.saved.push(session);
		},
		clear: () => {
			store.clearCount += 1;
		},
	};
	return store;
}

function nowInSeconds(): number {
	return Math.floor(Date.now() / 1000);
}

function createJwt(payload: Record<string, unknown>): string {
	return `header.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.signature`;
}

function isFitatuClientError(error: unknown): error is FitatuClientError {
	return error instanceof Error && error.name === "FitatuClientError" && "failure" in error && "attempts" in error;
}
