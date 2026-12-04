// Pure-logic tests for far-partner streaming: the client request scheduler and
// the server partner publication. Run with `bun test`.
import { describe, expect, test } from "bun:test";
import { PartnerPublication, planFocusChanges } from "../src/portal/partners";
import { StreamRequestScheduler } from "../src/portal/streamSchedule";

const config = { minDelay: 2, maxDelay: 30, keepInterval: 10 };

/** Run a request for every due item, finishing it `duration` seconds later. */
function fire(s: StreamRequestScheduler<string>, now: number, duration = 0): string[] {
	const due = s.takeDue(now);
	for (const item of due) s.finish(item, now + duration);
	return due;
}

describe("StreamRequestScheduler", () => {
	test("waiting part requests at once, then backs off exponentially up to the cap", () => {
		const s = new StreamRequestScheduler<string>(config);
		const times: number[] = [];
		for (let t = 0; t <= 200; t += 0.25) {
			s.update("p", "waiting", false, t);
			if (fire(s, t).length > 0) times.push(t);
		}
		expect(times.slice(0, 6)).toEqual([0, 2, 6, 14, 30, 60]);
		// Capped at maxDelay from then on.
		for (let i = 5; i < times.length; i++) expect(times[i] - times[i - 1]).toBe(30);
	});

	test("backoff schedule", () => {
		const s = new StreamRequestScheduler<string>(config);
		expect([0, 1, 2, 3, 4, 5, 6].map((n) => s.backoff(n))).toEqual([0, 2, 4, 8, 16, 30, 30]);
	});

	test("one request in flight per part, even if it yields across many ticks", () => {
		const s = new StreamRequestScheduler<string>(config);
		s.update("p", "waiting", false, 0);
		expect(s.takeDue(0)).toEqual(["p"]);
		for (let t = 0.25; t < 20; t += 0.25) {
			s.update("p", "waiting", false, t);
			expect(s.takeDue(t)).toEqual([]);
		}
		s.finish("p", 20);
		expect(s.isInFlight("p")).toBe(false);
		s.update("p", "waiting", false, 21);
		expect(s.takeDue(21)).toEqual([]);
		expect(s.takeDue(22)).toEqual(["p"]);
	});

	test("idle and paired-far parts never request", () => {
		const s = new StreamRequestScheduler<string>(config);
		for (let t = 0; t < 100; t += 1) {
			s.update("idle", "idle", false, t);
			s.update("far", "idle", true, t);
			expect(fire(s, t)).toEqual([]);
		}
	});

	test("thrash: partner streams in and straight out again does not reset backoff", () => {
		const s = new StreamRequestScheduler<string>(config);
		const requests: number[] = [];
		// Each request "works" for 1 second: pairs, then the far half streams out.
		let pairedUntil = -1;
		for (let t = 0; t <= 120; t += 0.25) {
			const paired = t < pairedUntil;
			s.update("p", paired ? "keep" : "waiting", paired, t);
			const due = s.takeDue(t);
			for (const item of due) {
				requests.push(t);
				s.finish(item, t);
				pairedUntil = t + 1;
			}
		}
		// Without carried-over backoff this would be one request every ~1.25 s.
		expect(requests.length).toBeLessThanOrEqual(8);
		expect(requests.slice(0, 5)).toEqual([0, 2, 6, 14, 30]);
	});

	test("backoff resets once the pair has stayed formed for stableTime", () => {
		const s = new StreamRequestScheduler<string>(config);
		for (const t of [0, 2, 6]) {
			s.update("p", "waiting", false, t);
			expect(fire(s, t)).toEqual(["p"]);
		}
		// Pairs at 7 and stays paired (far from the player) past maxDelay.
		for (let t = 7; t <= 40; t += 1) s.update("p", "idle", true, t);
		// Streams out: request immediately again.
		s.update("p", "waiting", false, 41);
		expect(fire(s, 41)).toEqual(["p"]);
		s.update("p", "waiting", false, 42);
		expect(fire(s, 43)).toEqual(["p"]); // 41 + minDelay
	});

	test("keep-alive: near a paired portal, refresh every keepInterval after the last request", () => {
		const s = new StreamRequestScheduler<string>(config);
		s.update("p", "waiting", false, 0);
		expect(fire(s, 0)).toEqual(["p"]);
		s.update("p", "keep", true, 1);
		const times: number[] = [];
		for (let t = 1; t <= 45; t += 0.5) {
			s.update("p", "keep", true, t);
			if (fire(s, t).length > 0) times.push(t);
		}
		expect(times).toEqual([10, 20, 30, 40]);
	});

	test("walking away stops keep-alive; walking back resumes without a burst", () => {
		const s = new StreamRequestScheduler<string>(config);
		s.update("p", "keep", true, 0);
		expect(fire(s, 0)).toEqual([]);
		expect(fire(s, 10)).toEqual(["p"]);
		s.update("p", "idle", true, 12);
		expect(fire(s, 25)).toEqual([]);
		s.update("p", "keep", true, 26); // last request at 10 -> due at 26 (now)
		expect(fire(s, 26)).toEqual(["p"]);
		s.update("p", "idle", true, 27);
		s.update("p", "keep", true, 28);
		expect(fire(s, 28)).toEqual([]); // last request at 26 -> due at 36
		expect(fire(s, 36)).toEqual(["p"]);
	});

	test("forget drops a part and ignores its late finish", () => {
		const s = new StreamRequestScheduler<string>(config);
		s.update("p", "waiting", false, 0);
		expect(s.takeDue(0)).toEqual(["p"]);
		s.forget("p");
		s.finish("p", 1);
		expect(s.takeDue(1)).toEqual([]);
		s.update("p", "waiting", false, 2);
		expect(s.takeDue(2)).toEqual(["p"]);
	});

	test("parts are scheduled independently", () => {
		const s = new StreamRequestScheduler<string>(config);
		s.update("a", "waiting", false, 0);
		expect(fire(s, 0)).toEqual(["a"]);
		s.update("b", "waiting", false, 1);
		expect(fire(s, 1)).toEqual(["b"]);
		s.update("a", "waiting", false, 2);
		s.update("b", "waiting", false, 2);
		expect(fire(s, 2)).toEqual(["a"]);
		expect(fire(s, 3)).toEqual(["b"]);
	});
});

interface Part {
	name: string;
	pos: number;
}

function publication() {
	const attrs = new Map<Part, number | undefined>();
	const writes: Array<[string, number | undefined]> = [];
	const pub = new PartnerPublication<Part, number>({
		read: (p) => p.pos,
		write: (p, v) => {
			attrs.set(p, v);
			writes.push([p.name, v]);
		},
		same: (a, b) => Math.abs(a - b) <= 0.1,
	});
	return { pub, attrs, writes };
}

describe("PartnerPublication", () => {
	test("publishes each half's partner position once paired, nothing while waiting", () => {
		const { pub, attrs } = publication();
		const spawn = { name: "spawn", pos: 0 };
		const ruins = { name: "ruins", pos: 400 };
		pub.set(spawn, "ruins");
		expect(attrs.get(spawn)).toBeUndefined();
		pub.set(ruins, "ruins");
		expect(attrs.get(spawn)).toBe(400);
		expect(attrs.get(ruins)).toBe(0);
		expect(pub.getPartner(spawn)).toBe(ruins);
	});

	test("movement re-publishes past the tolerance only", () => {
		const { pub, attrs, writes } = publication();
		const a = { name: "a", pos: 0 };
		const b = { name: "b", pos: 100 };
		pub.set(a, "k");
		pub.set(b, "k");
		const before = writes.length;
		b.pos = 100.05;
		pub.refresh();
		expect(writes.length).toBe(before);
		b.pos = 150;
		pub.refresh();
		expect(attrs.get(a)).toBe(150);
		expect(writes.length).toBe(before + 1);
	});

	test("removing a half clears the attribute on both; re-adding restores it", () => {
		const { pub, attrs } = publication();
		const a = { name: "a", pos: 0 };
		const b = { name: "b", pos: 100 };
		pub.set(a, "k");
		pub.set(b, "k");
		pub.remove(b);
		expect(attrs.get(a)).toBeUndefined();
		expect(attrs.get(b)).toBeUndefined();
		expect(pub.getPartner(a)).toBeUndefined();
		pub.set(b, "k");
		expect(attrs.get(a)).toBe(100);
		expect(attrs.get(b)).toBe(0);
	});

	test("re-keying moves the partner attribute to the new pair", () => {
		const { pub, attrs } = publication();
		const a = { name: "a", pos: 0 };
		const b = { name: "b", pos: 100 };
		const c = { name: "c", pos: 200 };
		pub.set(a, "x");
		pub.set(b, "x");
		pub.set(c, "y");
		pub.set(b, "y");
		expect(attrs.get(a)).toBeUndefined();
		expect(attrs.get(b)).toBe(200);
		expect(attrs.get(c)).toBe(100);
	});

	test("third part with the same key waits, takes over when a half leaves", () => {
		const { pub, attrs } = publication();
		const a = { name: "a", pos: 0 };
		const b = { name: "b", pos: 100 };
		const c = { name: "c", pos: 200 };
		pub.set(a, "k");
		pub.set(b, "k");
		pub.set(c, "k");
		expect(attrs.get(c)).toBeUndefined();
		pub.remove(a);
		expect(attrs.get(a)).toBeUndefined();
		expect(attrs.get(b)).toBe(200);
		expect(attrs.get(c)).toBe(100);
	});

	test("clear clears every published attribute", () => {
		const { pub, attrs } = publication();
		const a = { name: "a", pos: 0 };
		const b = { name: "b", pos: 100 };
		pub.set(a, "k");
		pub.set(b, "k");
		pub.clear();
		expect(attrs.get(a)).toBeUndefined();
		expect(attrs.get(b)).toBeUndefined();
		expect(pub.getPartners().size).toBe(0);
	});
});

describe("planFocusChanges", () => {
	test("adds within radius, keeps until past the release radius", () => {
		const current = new Set<string>();
		let plan = planFocusChanges(current, new Map([["far", 50]]), 64, 80);
		expect(plan).toEqual({ add: ["far"], remove: [] });
		current.add("far");
		plan = planFocusChanges(current, new Map([["far", 70]]), 64, 80);
		expect(plan).toEqual({ add: [], remove: [] });
		plan = planFocusChanges(current, new Map([["far", 81]]), 64, 80);
		expect(plan).toEqual({ add: [], remove: ["far"] });
	});

	test("drops a focus whose pair is gone", () => {
		const plan = planFocusChanges(new Set(["far"]), new Map(), 64, 80);
		expect(plan).toEqual({ add: [], remove: ["far"] });
	});

	test("does not add out-of-range candidates", () => {
		const plan = planFocusChanges(new Set<string>(), new Map([["far", 65]]), 64, 80);
		expect(plan).toEqual({ add: [], remove: [] });
	});
});
