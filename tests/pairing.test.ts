// Pure-logic tests for the auto-discovery pairing state machine. Run with `bun test`.
// pairing.ts only uses Map/Set operations that behave the same under roblox-ts and JS.
import { describe, expect, test } from "bun:test";
import { PairingRegistry } from "../src/portal/pairing";

interface FakePair {
	a: string;
	b: string;
	destroyed: boolean;
}

function setup(onCreate?: (a: string, b: string, registry: PairingRegistry<string, FakePair>) => FakePair | undefined) {
	const live = new Set<FakePair>();
	const created: FakePair[] = [];
	const registry: PairingRegistry<string, FakePair> = new PairingRegistry<string, FakePair>({
		create: (a, b) => {
			if (onCreate) {
				const custom = onCreate(a, b, registry);
				if (custom) {
					live.add(custom);
					created.push(custom);
				}
				return custom;
			}
			const pair = { a, b, destroyed: false };
			live.add(pair);
			created.push(pair);
			return pair;
		},
		destroy: (pair) => {
			expect(pair.destroyed).toBe(false);
			pair.destroyed = true;
			live.delete(pair);
		},
	});
	return { registry, live, created };
}

describe("PairingRegistry", () => {
	test("pairs two items with the same key, older one first", () => {
		const { registry, live } = setup();
		registry.set("spawn", "ruins");
		expect(live.size).toBe(0);
		expect(registry.getWaitingCount()).toBe(1);
		registry.set("ruinsPart", "ruins");
		expect(live.size).toBe(1);
		const [pair] = [...live];
		expect(pair.a).toBe("spawn");
		expect(pair.b).toBe("ruinsPart");
		expect(registry.getWaitingCount()).toBe(0);
		expect(registry.getPairCount()).toBe(1);
	});

	test("different keys do not pair", () => {
		const { registry, live } = setup();
		registry.set("a", "x");
		registry.set("b", "y");
		expect(live.size).toBe(0);
		expect(registry.getWaitingCount()).toBe(2);
	});

	test("live bug: partner streams in, out, and back in -> pair re-forms", () => {
		const { registry, live, created } = setup();
		registry.set("spawn", "ruins");
		registry.set("ruins#1", "ruins"); // streams in
		expect(live.size).toBe(1);
		registry.remove("ruins#1"); // streams out
		expect(live.size).toBe(0);
		expect(created[0].destroyed).toBe(true);
		expect(registry.isWaiting("spawn")).toBe(true); // old code forgot spawn here
		registry.set("ruins#2", "ruins"); // streams back (new instance)
		expect(live.size).toBe(1);
		const [pair] = [...live];
		expect(pair.a).toBe("spawn");
		expect(pair.b).toBe("ruins#2");
	});

	test("same instance coming back re-pairs", () => {
		const { registry, live } = setup();
		registry.set("a", "k");
		registry.set("b", "k");
		registry.remove("a");
		registry.set("a", "k");
		expect(live.size).toBe(1);
		expect(registry.getWaitingCount()).toBe(0);
	});

	test("both halves stream out and back in any order", () => {
		const { registry, live } = setup();
		registry.set("a", "k");
		registry.set("b", "k");
		registry.remove("b");
		registry.remove("a");
		expect(live.size).toBe(0);
		expect(registry.getWaitingCount()).toBe(0);
		registry.set("b", "k");
		registry.set("a", "k");
		expect(live.size).toBe(1);
	});

	test("waiting item that leaves is forgotten", () => {
		const { registry, live } = setup();
		registry.set("a", "k");
		registry.remove("a");
		expect(registry.getWaitingCount()).toBe(0);
		registry.set("b", "k");
		expect(live.size).toBe(0);
		expect(registry.isWaiting("b")).toBe(true);
	});

	test("key arriving late (attribute after tag) pairs", () => {
		const { registry, live } = setup();
		registry.set("a", "k");
		registry.set("b", undefined); // tagged, attribute not there yet
		expect(live.size).toBe(0);
		registry.set("b", "k");
		expect(live.size).toBe(1);
	});

	test("key change moves a paired item to a new pair and frees its partner", () => {
		const { registry, live } = setup();
		registry.set("a", "k1");
		registry.set("b", "k1");
		registry.set("c", "k2");
		registry.set("b", "k2");
		expect(live.size).toBe(1);
		const [pair] = [...live];
		expect([pair.a, pair.b].sort()).toEqual(["b", "c"]);
		expect(registry.isWaiting("a")).toBe(true);
	});

	test("third item with the same key waits, takes over when a half leaves", () => {
		const { registry, live } = setup();
		registry.set("a", "k");
		registry.set("b", "k");
		registry.set("c", "k");
		expect(live.size).toBe(1);
		expect(registry.isWaiting("c")).toBe(true);
		registry.remove("b");
		expect(live.size).toBe(1);
		const [pair] = [...live];
		expect([pair.a, pair.b].sort()).toEqual(["a", "c"]);
		expect(registry.getWaitingCount()).toBe(0);
	});

	test("repeated set with the same key is a no-op", () => {
		const { registry, created } = setup();
		registry.set("a", "k");
		registry.set("b", "k");
		registry.set("a", "k");
		registry.set("b", "k");
		expect(created.length).toBe(1);
	});

	test("refresh rebuilds a pair", () => {
		const { registry, live, created } = setup();
		registry.set("a", "k");
		registry.set("b", "k");
		registry.refresh("a");
		expect(created.length).toBe(2);
		expect(created[0].destroyed).toBe(true);
		expect(live.size).toBe(1);
		registry.refresh("zzz"); // unknown: no-op
		expect(created.length).toBe(2);
	});

	test("refresh keeps the same partner and order even with a third item waiting", () => {
		const { registry, live, created } = setup();
		registry.set("a", "k");
		registry.set("b", "k");
		registry.set("c", "k"); // waits
		registry.refresh("b"); // e.g. PortalFace changed on b
		expect(created.length).toBe(2);
		expect(created[0].destroyed).toBe(true);
		expect(live.size).toBe(1);
		const [pair] = [...live];
		expect(pair.a).toBe("a");
		expect(pair.b).toBe("b");
		expect(registry.isWaiting("c")).toBe(true);
		expect(registry.getWaitingCount()).toBe(1);
		registry.refresh("c"); // waiting: nothing built, no-op
		expect(created.length).toBe(2);
	});

	test("refresh while create yields discards the stale pair and rebuilds", () => {
		let reenter = true;
		const { registry, live, created } = setup((a, b, reg) => {
			if (reenter) {
				reenter = false;
				reg.refresh(b);
			}
			return { a, b, destroyed: false };
		});
		registry.set("a", "k");
		registry.set("b", "k");
		expect(created.length).toBe(2);
		expect(created[1].destroyed).toBe(true); // outer (late) result, recorded after the nested one
		expect(live.size).toBe(1);
		expect(registry.getPairCount()).toBe(1);
		expect(registry.getPair("a")).toBe(created[0]);
	});

	test("failed create leaves both waiting; a later item still pairs", () => {
		let fail = true;
		const { registry, live } = setup((a, b) => (fail ? undefined : { a, b, destroyed: false }));
		registry.set("a", "k");
		registry.set("b", "k");
		expect(live.size).toBe(0);
		expect(registry.getWaitingCount()).toBe(2);
		fail = false;
		registry.set("c", "k");
		expect(live.size).toBe(1);
		expect(registry.getWaitingCount()).toBe(1);
	});

	test("item leaving while create yields discards the late pair and frees the partner", () => {
		let reenter = true;
		const { registry, live, created } = setup((a, b, reg) => {
			if (reenter) {
				reenter = false;
				reg.remove(b); // b streams out while Portal construction waits on PlayerGui
			}
			return { a, b, destroyed: false };
		});
		registry.set("a", "k");
		registry.set("b", "k");
		expect(created.length).toBe(1);
		expect(created[0].destroyed).toBe(true);
		expect(live.size).toBe(0);
		expect(registry.isWaiting("a")).toBe(true);
		registry.set("b", "k");
		expect(live.size).toBe(1);
	});

	test("clear while create yields discards the late pair", () => {
		let reenter = true;
		const { registry, live, created } = setup((a, b, reg) => {
			if (reenter) {
				reenter = false;
				reg.clear();
			}
			return { a, b, destroyed: false };
		});
		registry.set("a", "k");
		registry.set("b", "k");
		expect(created[0].destroyed).toBe(true);
		expect(live.size).toBe(0);
		expect(registry.getWaitingCount()).toBe(0);
	});

	test("clear destroys every pair once and forgets everything", () => {
		const { registry, live, created } = setup();
		registry.set("a", "k1");
		registry.set("b", "k1");
		registry.set("c", "k2");
		registry.set("d", "k2");
		registry.set("e", "k3");
		registry.clear();
		expect(live.size).toBe(0);
		expect(created.every((p) => p.destroyed)).toBe(true);
		expect(registry.getWaitingCount()).toBe(0);
		expect(registry.getPairCount()).toBe(0);
	});

	test("random churn with refresh, failed creates and re-entrant changes keeps the invariant", () => {
		const items = ["p1", "p2", "p3", "p4", "p5", "p6", "p7"];
		const keys = [undefined, "x", "y"];
		const state = new Map<string, string | undefined>();
		let seed = 987654;
		const rand = (n: number) => {
			seed = (seed * 1103515245 + 12345) % 2147483648;
			return seed % n;
		};
		let depth = 0;
		const step = (reg: PairingRegistry<string, FakePair>) => {
			const item = items[rand(items.length)];
			if (rand(4) === 0) {
				reg.refresh(item);
			} else {
				const key = keys[rand(keys.length)];
				state.set(item, key);
				reg.set(item, key);
			}
		};
		const { registry, live } = setup((a, b, reg) => {
			// Models Portal construction yielding: other parts change meanwhile.
			if (depth < 3 && rand(3) === 0) {
				depth += 1;
				step(reg);
				depth -= 1;
			}
			if (rand(10) === 0) return undefined; // construction failed
			return { a, b, destroyed: false };
		});
		for (let i = 0; i < 5000; i++) {
			step(registry);
			// Failed creates can leave two same-key items both waiting, so check the
			// weaker invariant: every eligible item is in exactly one live pair or waiting.
			let eligible = 0;
			for (const [item, k] of state) {
				if (k === undefined) {
					expect(registry.getPair(item)).toBeUndefined();
					expect(registry.isWaiting(item)).toBe(false);
					continue;
				}
				eligible += 1;
				const pair = registry.getPair(item);
				expect(pair === undefined).toBe(registry.isWaiting(item));
				if (pair) {
					expect(live.has(pair)).toBe(true);
					expect(state.get(pair.a)).toBe(k);
					expect(state.get(pair.b)).toBe(k);
				}
			}
			expect(live.size).toBe(registry.getPairCount());
			expect(registry.getPairCount() * 2 + registry.getWaitingCount()).toBe(eligible);
		}
	});

	test("random churn keeps the invariant", () => {
		const { registry, live } = setup();
		const items = ["p1", "p2", "p3", "p4", "p5", "p6"];
		const keys = [undefined, "x", "y"];
		const state = new Map<string, string | undefined>();
		let seed = 12345;
		const rand = (n: number) => {
			seed = (seed * 1103515245 + 12345) % 2147483648;
			return seed % n;
		};
		for (let i = 0; i < 5000; i++) {
			const item = items[rand(items.length)];
			const key = keys[rand(keys.length)];
			registry.set(item, key);
			state.set(item, key);
			// Invariant: per key, pairs = floor(count/2), waiting = count % 2.
			const counts = new Map<string, number>();
			for (const [, k] of state) if (k !== undefined) counts.set(k, (counts.get(k) ?? 0) + 1);
			let expectedPairs = 0;
			let expectedWaiting = 0;
			for (const [, c] of counts) {
				expectedPairs += Math.floor(c / 2);
				expectedWaiting += c % 2;
			}
			expect(live.size).toBe(expectedPairs);
			expect(registry.getPairCount()).toBe(expectedPairs);
			expect(registry.getWaitingCount()).toBe(expectedWaiting);
			for (const pair of live) {
				expect(state.get(pair.a)).toBe(state.get(pair.b));
				expect(registry.getPair(pair.a)).toBe(pair);
				expect(registry.getPair(pair.b)).toBe(pair);
			}
		}
	});
});
