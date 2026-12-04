/**
 * Pure pair-matching state machine used by `PortalGroup` auto-discovery.
 *
 * Knows nothing about Roblox: items are opaque (BaseParts in practice) and the
 * caller reports each item's current pair key with `set(item, key)` (or
 * `undefined` when the item is not eligible: untagged, out of Workspace,
 * streamed out, missing attribute). The registry keeps the invariant
 *
 *   every eligible item is either paired with exactly one other eligible item
 *   that has the same key, or waiting for one,
 *
 * no matter in which order items arrive, leave, change key or come back. When
 * a paired item leaves, its partner goes back to waiting (and re-pairs with any
 * other waiting item with the same key), which is what lets a portal re-form
 * after one half streams out and back in.
 *
 * `create` may yield (Portal construction waits for PlayerGui). Anything that
 * happens to either item during that yield invalidates the pending pair; the
 * late result is then handed straight to `destroy` and never recorded.
 *
 * Written against the subset of Map/Set that behaves the same in roblox-ts and
 * plain JS (get/set/has/delete, for-of) so it can be unit-tested under bun.
 */
export interface PairingCallbacks<Item, Pair> {
	/** Build a pair from two items with the same key. `a` is the one that waited longer. Return undefined on failure. */
	create: (a: Item, b: Item, key: string) => Pair | undefined;
	/** Tear down a pair previously returned by `create`. */
	destroy: (pair: Pair) => void;
}

interface PendingToken {
	readonly id: number;
}

export class PairingRegistry<Item extends defined, Pair extends defined> {
	private keyOf = new Map<Item, string>();
	private partnerOf = new Map<Item, Item>();
	/** For both items of a pair (pending or built): the item passed to `create` as `a`. */
	private firstOf = new Map<Item, Item>();
	private pairOf = new Map<Item, Pair>();
	private pendingOf = new Map<Item, PendingToken>();
	private waiting = new Map<string, Map<Item, number>>();
	private waitingCount = 0;
	private pairCount = 0;
	private seq = 0;
	private callbacks: PairingCallbacks<Item, Pair>;

	constructor(callbacks: PairingCallbacks<Item, Pair>) {
		this.callbacks = callbacks;
	}

	/**
	 * Report `item`'s current pair key, or `undefined` if it is not eligible.
	 * Idempotent: reporting the same key again does nothing.
	 */
	set(item: Item, key: string | undefined): void {
		const previous = this.keyOf.get(item);
		if (previous === key) return;
		if (previous !== undefined) this.detach(item, previous);
		if (key !== undefined) {
			this.keyOf.set(item, key);
			this.match(item, key);
		}
	}

	/** Same as `set(item, undefined)`. */
	remove(item: Item): void {
		this.set(item, undefined);
	}

	/**
	 * Rebuild `item`'s pair (if any) with the same partner in the same order, e.g.
	 * after a config attribute changed. A waiting item has nothing built yet, so
	 * this is a no-op for it.
	 */
	refresh(item: Item): void {
		const key = this.keyOf.get(item);
		if (key === undefined) return;
		const partner = this.partnerOf.get(item);
		if (partner === undefined) return;
		const first = this.firstOf.get(item) ?? item;
		const second = first === item ? partner : item;
		// Keep the same partner: going through `match` here could hand the partner
		// to a third waiting item with the same key just because a face changed.
		this.unlink(item, partner);
		this.link(first, second, key);
	}

	/** Tear down every pair and forget every item. */
	clear(): void {
		const livePairs = new Set<Pair>();
		for (const [, pair] of this.pairOf) livePairs.add(pair);
		this.keyOf = new Map();
		this.partnerOf = new Map();
		this.firstOf = new Map();
		this.pairOf = new Map();
		this.pendingOf = new Map();
		this.waiting = new Map();
		this.waitingCount = 0;
		this.pairCount = 0;
		for (const pair of livePairs) this.callbacks.destroy(pair);
	}

	getPair(item: Item): Pair | undefined {
		return this.pairOf.get(item);
	}

	isWaiting(item: Item): boolean {
		const key = this.keyOf.get(item);
		return key !== undefined && this.waiting.get(key)?.has(item) === true;
	}

	/** Number of eligible items with no partner yet. */
	getWaitingCount(): number {
		return this.waitingCount;
	}

	/** Number of live pairs. */
	getPairCount(): number {
		return this.pairCount;
	}

	private detach(item: Item, key: string): void {
		this.keyOf.delete(item);
		const bucket = this.waiting.get(key);
		if (bucket?.has(item)) {
			this.removeWaiting(bucket, item, key);
			return;
		}
		const partner = this.partnerOf.get(item);
		if (partner === undefined) return;
		this.unlink(item, partner);
		// The partner is still eligible: put it back in the pool so it re-pairs
		// when this item (or another with the same key) shows up.
		const partnerKey = this.keyOf.get(partner);
		if (partnerKey !== undefined) this.match(partner, partnerKey);
	}

	private match(item: Item, key: string): void {
		const bucket = this.waiting.get(key);
		let other: Item | undefined;
		let otherSeq: number | undefined;
		if (bucket) {
			for (const [candidate, candidateSeq] of bucket) {
				if (candidate !== item && (otherSeq === undefined || candidateSeq < otherSeq)) {
					other = candidate;
					otherSeq = candidateSeq;
				}
			}
		}
		if (other === undefined) {
			this.pushWaiting(item, key);
			return;
		}

		this.removeWaiting(bucket!, other, key);
		this.link(other, item, key);
	}

	/** Pair two unpaired, non-waiting items with key `key`; `a` becomes the pair's first item. */
	private link(a: Item, b: Item, key: string): void {
		this.partnerOf.set(a, b);
		this.partnerOf.set(b, a);
		this.firstOf.set(a, a);
		this.firstOf.set(b, a);
		this.seq += 1;
		const token: PendingToken = { id: this.seq };
		this.pendingOf.set(a, token);
		this.pendingOf.set(b, token);

		const pair = this.callbacks.create(a, b, key);

		const stillPending = this.pendingOf.get(a) === token && this.pendingOf.get(b) === token;
		if (!stillPending) {
			// Something changed while `create` ran; the registry already moved on.
			if (pair !== undefined) this.callbacks.destroy(pair);
			return;
		}
		this.pendingOf.delete(a);
		this.pendingOf.delete(b);
		if (pair === undefined) {
			// Construction failed: leave both waiting rather than forgetting them.
			this.partnerOf.delete(a);
			this.partnerOf.delete(b);
			this.firstOf.delete(a);
			this.firstOf.delete(b);
			this.pushWaiting(a, key);
			this.pushWaiting(b, key);
			return;
		}
		this.pairOf.set(a, pair);
		this.pairOf.set(b, pair);
		this.pairCount += 1;
	}

	/** Forget the link between `item` and `partner` (pending or built), destroying a built pair. */
	private unlink(item: Item, partner: Item): void {
		this.partnerOf.delete(item);
		this.partnerOf.delete(partner);
		this.firstOf.delete(item);
		this.firstOf.delete(partner);
		this.pendingOf.delete(item);
		this.pendingOf.delete(partner);
		const pair = this.pairOf.get(item);
		this.pairOf.delete(item);
		this.pairOf.delete(partner);
		if (pair !== undefined) {
			this.pairCount -= 1;
			this.callbacks.destroy(pair);
		}
	}

	private removeWaiting(bucket: Map<Item, number>, item: Item, key: string): void {
		bucket.delete(item);
		this.waitingCount -= 1;
		// Drop empty buckets so keys that change at runtime don't pile up.
		// (No `size`: it is a property in JS but a method in roblox-ts.)
		for (const [_item] of bucket) return;
		this.waiting.delete(key);
	}

	private pushWaiting(item: Item, key: string): void {
		let bucket = this.waiting.get(key);
		if (!bucket) {
			bucket = new Map();
			this.waiting.set(key, bucket);
		}
		if (bucket.has(item)) return;
		this.seq += 1;
		bucket.set(item, this.seq);
		this.waitingCount += 1;
	}
}
