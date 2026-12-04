/**
 * Pure scheduler deciding when the client asks the server to stream in the
 * area around a portal's far partner (`Player:RequestStreamAroundAsync`).
 *
 * Knows nothing about Roblox: the caller reports, for each portal part, what
 * it needs right now and the current time, then asks which parts are due:
 *
 * - `"waiting"`: the part has no partner on this client but knows where the
 *   partner is. Request at once, then retry with exponential backoff
 *   (`minDelay`, doubling up to `maxDelay`) for as long as it keeps waiting.
 * - `"keep"`: the part is paired and the player is close to it. Re-request
 *   the partner area every `keepInterval` so the far half is refreshed before
 *   it is streamed out, instead of tearing the portal down and rebuilding it.
 * - `"idle"`: nothing to do (paired and far away, no partner position known,
 *   streaming help off).
 *
 * Anti-thrash rules:
 * - At most one request in flight per part (`takeDue` marks it, `finish`
 *   clears it).
 * - Backoff survives a part going from paired back to waiting, so a partner
 *   that streams in and straight out again cannot cause a request burst. It
 *   only resets once the pair has stayed formed for `stableTime`.
 * - Going idle and back never makes a request sooner than the backoff allows.
 *
 * Written against the Map subset that behaves the same in roblox-ts and plain
 * JS (get/set/has/delete, for-of) and without `math`/`Math`, so it runs under
 * bun tests.
 */
export type StreamNeed = "waiting" | "keep" | "idle";

export interface StreamScheduleConfig {
	/** First retry delay (seconds) after a request while still waiting. */
	minDelay: number;
	/** Largest retry delay (seconds) while waiting. */
	maxDelay: number;
	/** Interval (seconds) between keep-alive requests while paired and near. */
	keepInterval: number;
	/** Seconds a pair must stay formed before the waiting backoff resets. Defaults to `maxDelay`. */
	stableTime?: number;
}

interface Entry {
	need: StreamNeed;
	/** Requests made in the current backoff run (0 = next waiting request is immediate). */
	attempts: number;
	/** Earliest time the next request may start. */
	nextAt: number;
	/** Time of the last finished request, if any. */
	lastAt?: number;
	inFlight: boolean;
	/** When the part last became paired ("keep"/"idle" after "waiting"). */
	pairedSince?: number;
}

export class StreamRequestScheduler<Item extends defined> {
	private entries = new Map<Item, Entry>();
	private config: StreamScheduleConfig;
	private stableTime: number;

	constructor(config: StreamScheduleConfig) {
		this.config = config;
		this.stableTime = config.stableTime ?? config.maxDelay;
	}

	/**
	 * Report what `item` needs at time `now`. `paired` says whether it currently
	 * has a partner (used to reset backoff once a pair has been stable).
	 */
	update(item: Item, need: StreamNeed, paired: boolean, now: number): void {
		let entry = this.entries.get(item);
		if (!entry) {
			entry = { need: "idle", attempts: 0, nextAt: now, inFlight: false };
			this.entries.set(item, entry);
		}

		if (paired) {
			if (entry.pairedSince === undefined) entry.pairedSince = now;
			if (entry.attempts > 0 && now - entry.pairedSince >= this.stableTime) entry.attempts = 0;
		} else {
			entry.pairedSince = undefined;
		}

		const previous = entry.need;
		entry.need = need;
		if (need === previous) return;

		if (need === "keep") {
			// Just paired (or the player just walked up): the partner is present now,
			// so the next refresh is one keep interval after the last request.
			const base = entry.lastAt ?? now;
			entry.nextAt = base + this.config.keepInterval;
			if (entry.nextAt < now) entry.nextAt = now;
		} else if (need === "waiting") {
			// Respect the current backoff: never earlier than already scheduled for a
			// waiting retry, but no later than the backoff from the last request.
			const earliest = entry.lastAt === undefined ? now : entry.lastAt + this.backoff(entry.attempts);
			entry.nextAt = earliest < now ? now : earliest;
		}
	}

	/** Items whose request should start now. Marks each as in flight. */
	takeDue(now: number): Item[] {
		const due: Item[] = [];
		for (const [item, entry] of this.entries) {
			if (entry.inFlight || entry.need === "idle" || now < entry.nextAt) continue;
			entry.inFlight = true;
			due.push(item);
		}
		return due;
	}

	/** A request for `item` finished (successfully or not) at `now`. */
	finish(item: Item, now: number): void {
		const entry = this.entries.get(item);
		if (!entry) return;
		entry.inFlight = false;
		entry.lastAt = now;
		if (entry.need === "waiting") {
			entry.attempts += 1;
			entry.nextAt = now + this.backoff(entry.attempts);
		} else {
			entry.nextAt = now + this.config.keepInterval;
		}
	}

	/** Forget `item` (untracked / destroyed). A late `finish` for it is ignored. */
	forget(item: Item): void {
		this.entries.delete(item);
	}

	clear(): void {
		this.entries = new Map();
	}

	isInFlight(item: Item): boolean {
		return this.entries.get(item)?.inFlight === true;
	}

	/** Delay before the next waiting request after `attempts` requests in this run. */
	backoff(attempts: number): number {
		if (attempts <= 0) return 0;
		let delay = this.config.minDelay;
		for (let i = 1; i < attempts && delay < this.config.maxDelay; i++) delay *= 2;
		return delay > this.config.maxDelay ? this.config.maxDelay : delay;
	}
}
