import { PairingRegistry } from "./pairing";

/**
 * Pure server-side bookkeeping behind `PortalPartnerPublisher`: pairs portal
 * parts with the same `PairingRegistry` rules the client uses, and tells each
 * part where its partner is through `write(part, partnerTransform)`.
 *
 * Knows nothing about Roblox: transforms are opaque (`CFrame` in practice),
 * read through `read` and compared with `same`, so it can be unit-tested
 * under bun.
 */
export interface PartnerPublicationHooks<Item, Transform> {
	/** Current transform of `item`, or undefined if it cannot be read. */
	read: (item: Item) => Transform | undefined;
	/** Publish `value` (the partner's transform) on `item`; undefined clears it. */
	write: (item: Item, value: Transform | undefined) => void;
	/** Whether two transforms are close enough that no re-publish is needed. */
	same: (a: Transform, b: Transform) => boolean;
}

interface PublishedPair<Item> {
	readonly a: Item;
	readonly b: Item;
}

export class PartnerPublication<Item extends defined, Transform extends defined> {
	private hooks: PartnerPublicationHooks<Item, Transform>;
	/** Value last written on each paired item (its partner's transform). */
	private published = new Map<Item, Transform>();
	private partnerOf = new Map<Item, Item>();
	private registry: PairingRegistry<Item, PublishedPair<Item>>;

	constructor(hooks: PartnerPublicationHooks<Item, Transform>) {
		this.hooks = hooks;
		this.registry = new PairingRegistry<Item, PublishedPair<Item>>({
			create: (a, b) => {
				this.partnerOf.set(a, b);
				this.partnerOf.set(b, a);
				this.publish(a, b);
				this.publish(b, a);
				return { a, b };
			},
			destroy: (pair) => {
				this.unpublish(pair.a, pair.b);
				this.unpublish(pair.b, pair.a);
			},
		});
	}

	/** Report `item`'s current pair key (undefined = not eligible). */
	set(item: Item, key: string | undefined): void {
		this.registry.set(item, key);
	}

	remove(item: Item): void {
		this.registry.remove(item);
	}

	/** Re-read every paired item's partner and re-publish the ones that moved. */
	refresh(): void {
		for (const [item, partner] of this.partnerOf) this.publish(item, partner);
	}

	/** Partner of `item`, if paired. */
	getPartner(item: Item): Item | undefined {
		return this.partnerOf.get(item);
	}

	/** Iterate current pairs as [item, partner] (each pair appears twice, once per side). */
	getPartners(): ReadonlyMap<Item, Item> {
		return this.partnerOf;
	}

	/** Clear every published value and forget everything. */
	clear(): void {
		this.registry.clear();
	}

	private publish(item: Item, partner: Item): void {
		const value = this.hooks.read(partner);
		if (value === undefined) return;
		const previous = this.published.get(item);
		if (previous !== undefined && this.hooks.same(previous, value)) return;
		this.published.set(item, value);
		this.hooks.write(item, value);
	}

	private unpublish(item: Item, partner: Item): void {
		if (this.partnerOf.get(item) === partner) this.partnerOf.delete(item);
		if (this.published.has(item)) {
			this.published.delete(item);
			this.hooks.write(item, undefined);
		}
	}
}

/**
 * Hysteresis set update for "keep this far partner pinned while the player is
 * near its portal" (server `Player:AddReplicationFocus`). An item is added when
 * its distance is `<= radius` and only removed once it is `> releaseRadius`
 * (or no longer a candidate), so a player standing on the edge does not flip
 * the focus every tick.
 */
export function planFocusChanges<Item extends defined>(
	current: ReadonlySet<Item>,
	candidates: ReadonlyMap<Item, number>,
	radius: number,
	releaseRadius: number,
): { add: Item[]; remove: Item[] } {
	const add: Item[] = [];
	const remove: Item[] = [];
	for (const [item, distance] of candidates) {
		if (!current.has(item) && distance <= radius) add.push(item);
	}
	for (const item of current) {
		const distance = candidates.get(item);
		if (distance === undefined || distance > releaseRadius) remove.push(item);
	}
	return { add, remove };
}
