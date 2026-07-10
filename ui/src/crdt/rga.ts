/**
 * RGA (Replicated Growable Array) CRDT — client-side TypeScript implementation.
 *
 * This mirrors the Go backend implementation exactly so both sides can
 * exchange ops and converge to identical document states.
 *
 * Algorithm summary
 * -----------------
 * Every character is a Node with a unique ID = { site: string, clock: number }.
 * Total order: higher clock → placed later; ties broken by site descending
 * (lexicographic). This order is globally deterministic, making concurrent
 * inserts at the same position resolve to the same sequence on every replica.
 *
 * Insertions carry a "leftId" — the ID of the node immediately to their left.
 * Deletions tombstone the node (keeping the ID stable for future causal ops).
 * Formatting uses LWW (last-writer-wins) keyed by (clock, site) on each node.
 */

// ---- ID ---------------------------------------------------------------

export interface NodeID {
  site: string;
  clock: number;
}

export const ZERO_ID: NodeID = { site: "", clock: 0 };

/** Returns true if a should be ordered before b (lower priority). */
export function idLess(a: NodeID, b: NodeID): boolean {
  if (a.clock !== b.clock) return a.clock < b.clock;
  return a.site < b.site;
}

export function idEqual(a: NodeID, b: NodeID): boolean {
  return a.site === b.site && a.clock === b.clock;
}

// ---- Attrs ------------------------------------------------------------

export interface Attrs {
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
  heading?: number; // 0 = none, 1 = H1, 2 = H2
  list?: boolean;
}

// ---- Node -------------------------------------------------------------

export interface RGANode {
  id: NodeID;
  char: string;
  deleted: boolean;
  leftId: NodeID;    // authored left predecessor (for snapshot correctness)
  attrs?: Attrs;
  attrClock?: number;
  attrSite?: string;
}

// ---- Operation --------------------------------------------------------

export type OpType = "insert" | "delete" | "format";

export interface Op {
  type: OpType;
  id: NodeID;
  leftId?: NodeID;
  char?: string;
  attrs?: Attrs;
  authClock?: number;
  authSite?: string;
}

// ---- RGA --------------------------------------------------------------

export class RGA {
  /** Ordered sequence including tombstones. Index 0 is sentinel root. */
  private nodes: RGANode[];
  /** Fast lookup by ID */
  private index: Map<string, RGANode>;

  constructor() {
    const root: RGANode = { id: ZERO_ID, char: "", deleted: true, leftId: ZERO_ID };
    this.nodes = [root];
    this.index = new Map([[this.key(ZERO_ID), root]]);
  }

  private key(id: NodeID): string {
    return `${id.site}@${id.clock}`;
  }

  // ---- Apply ----------------------------------------------------------

  apply(op: Op): void {
    switch (op.type) {
      case "insert":
        this.applyInsert(op);
        break;
      case "delete":
        this.applyDelete(op);
        break;
      case "format":
        this.applyFormat(op);
        break;
    }
  }

  private applyInsert(op: Op): void {
    if (this.index.has(this.key(op.id))) return; // idempotent

    const leftId = op.leftId ?? ZERO_ID;
    const leftPos = this.posOf(leftId);
    if (leftPos < 0) {
      console.warn("RGA: left node not found", leftId);
      return;
    }

    const newNode: RGANode = { id: op.id, char: op.char ?? "", deleted: false, leftId };

    // RGA ordering rule with proper descendant skipping:
    // Scan right from leftPos+1. For nodes sharing our leftId (siblings):
    //   - If candidate has higher priority (candidate >= op), skip it AND all its descendants.
    //   - If candidate has lower priority (candidate < op), stop — insert here.
    // Descendants are nodes whose leftId != our leftId that follow a sibling.
    let insertAt = leftPos + 1;
    while (insertAt < this.nodes.length) {
      const candidate = this.nodes[insertAt];
      if (idEqual(candidate.leftId, leftId)) {
        // Same parent — direct sibling comparison
        if (idLess(candidate.id, op.id)) {
          // Our node has higher priority — insert here
          break;
        }
        // candidate has higher or equal priority — skip it and its descendants
        insertAt++;
        // Skip all descendants (nodes whose leftId != our leftId)
        while (insertAt < this.nodes.length && !idEqual(this.nodes[insertAt].leftId, leftId)) {
          insertAt++;
        }
      } else {
        // Shouldn't normally reach here due to descendant skipping above, but stop if we do
        break;
      }
    }

    this.nodes.splice(insertAt, 0, newNode);
    this.index.set(this.key(op.id), newNode);
  }

  private applyDelete(op: Op): void {
    const node = this.index.get(this.key(op.id));
    if (!node) return; // not yet received — in production: buffer
    node.deleted = true;
  }

  private applyFormat(op: Op): void {
    const node = this.index.get(this.key(op.id));
    if (!node) return;

    const prevClock = node.attrClock ?? 0;
    const prevSite = node.attrSite ?? "";

    // LWW: keep whichever has higher (clock, site)
    const newClock = op.authClock ?? 0;
    const newSite = op.authSite ?? "";
    const prevID: NodeID = { site: prevSite, clock: prevClock };
    const newID: NodeID = { site: newSite, clock: newClock };

    if (idLess(newID, prevID)) return; // old wins

    // Replace attrs entirely — the sender is responsible for including
    // all desired attrs in the op. This avoids stale attrs accumulating.
    node.attrs = op.attrs ?? {};
    node.attrClock = newClock;
    node.attrSite = newSite;
  }

  // ---- Merge ----------------------------------------------------------

  /**
   * Merge integrates a batch of ops (e.g. a full snapshot or offline queue).
   * Inserts are sorted by clock ascending to respect causal order.
   */
  merge(ops: Op[]): void {
    const inserts = ops
      .filter((o) => o.type === "insert")
      .sort((a, b) => a.id.clock - b.id.clock);
    const others = ops.filter((o) => o.type !== "insert");

    for (const op of inserts) this.apply(op);
    for (const op of others) this.apply(op);
  }

  // ---- Snapshot -------------------------------------------------------

  /** Returns ops sufficient to reconstruct current state (for sync). */
  snapshot(): Op[] {
    const ops: Op[] = [];
    for (let i = 1; i < this.nodes.length; i++) {
      const n = this.nodes[i];
      ops.push({ type: "insert", id: n.id, leftId: n.leftId, char: n.char });
      if (n.deleted) {
        ops.push({ type: "delete", id: n.id });
      }
      if (n.attrs && n.attrClock !== undefined) {
        ops.push({
          type: "format",
          id: n.id,
          attrs: n.attrs,
          authClock: n.attrClock,
          authSite: n.attrSite,
        });
      }
    }
    return ops;
  }

  // ---- Text / Slate bridge -------------------------------------------

  /** Returns visible characters as a plain string. */
  text(): string {
    return this.nodes
      .filter((n) => !n.deleted && n.char)
      .map((n) => n.char)
      .join("");
  }

  /** Returns the list of visible nodes (excluding the sentinel root). */
  visibleNodes(): RGANode[] {
    return this.nodes.filter((n) => !n.deleted && n.char !== "");
  }

  /** Returns the visible position (0-indexed) for a given node ID, or -1. */
  visiblePos(id: NodeID): number {
    let pos = 0;
    for (const n of this.nodes) {
      if (idEqual(n.id, id)) return n.deleted ? -1 : pos;
      if (!n.deleted && n.char !== "") pos++;
    }
    return -1;
  }

  /** Returns the node ID at a given visible position. */
  idAtPos(pos: number): NodeID | null {
    let cur = 0;
    for (const n of this.nodes) {
      if (n.deleted || n.char === "") continue;
      if (cur === pos) return n.id;
      cur++;
    }
    return null;
  }

  /** Returns the ID of the node immediately to the left of visible position. */
  leftIdOf(pos: number): NodeID {
    if (pos === 0) return ZERO_ID;
    let cur = 0;
    let lastVisible: NodeID = ZERO_ID;
    for (const n of this.nodes) {
      if (n.deleted || n.char === "") continue;
      if (cur === pos) return lastVisible;
      lastVisible = n.id;
      cur++;
    }
    return lastVisible;
  }

  /** Returns the raw nodes array length (for debugging). */
  get length(): number {
    return this.nodes.length;
  }

  private posOf(id: NodeID): number {
    for (let i = 0; i < this.nodes.length; i++) {
      if (idEqual(this.nodes[i].id, id)) return i;
    }
    return -1;
  }
}
