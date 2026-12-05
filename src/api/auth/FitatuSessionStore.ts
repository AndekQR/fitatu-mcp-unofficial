import type { FitatuAuthSession } from "./FitatuAuthSession.ts";

export interface FitatuSessionStore {
	load(username: string): FitatuAuthSession | undefined;
	save(username: string, session: FitatuAuthSession): void;
	clear(): void;
}
