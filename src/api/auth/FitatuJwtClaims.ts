import { ObjectUtils } from "../../shared/ObjectUtils.ts";

/** Returns the token's `exp` claim in epoch milliseconds, or undefined when the token has no readable expiry. */
export function readJwtExpiryMs(token: string): number | undefined {
	const [, encodedPayload] = token.split(".");
	if (!encodedPayload) {
		return undefined;
	}

	try {
		const payload: unknown = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8"));
		if (!ObjectUtils.isRecord(payload) || typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) {
			return undefined;
		}
		return payload.exp * 1000;
	} catch {
		return undefined;
	}
}
