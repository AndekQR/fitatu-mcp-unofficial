import type { FitatuApiClientBaseOptions } from "../fitatuApiClientBase/FitatuApiClientBaseOptions.ts";
import type { FitatuCredentials } from "./FitatuCredentials.ts";
import type { FitatuSessionStore } from "./FitatuSessionStore.ts";

export interface FitatuAuthClientOptions extends Pick<
	FitatuApiClientBaseOptions,
	"baseUrl" | "fetchFn" | "mobileClientProfile"
> {
	readonly credentialsProvider?: () => FitatuCredentials;
	readonly sessionStore?: FitatuSessionStore;
}
