/**
 * RGA (Replicated Growable Array) CRDT — client-side TypeScript implementation.
 *
 * Mirrors the Go backend implementation exactly so both sides exchange ops
 * and converge to identical document states.
 *
 * Total order: higher clock wins; ties broken by site lexicographic descending.
 * This is deterministic on every replica → concurrent inserts always resolve
 * to the same sequence (commutativity + associativity by construction).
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
  heading?: number; // kept for Go interop
  list?: boolean;   // kept for Go interop
  blockType?: string; // "heading-1" | "heading-2" | "list-item" — stored on \n terminators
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
      case "insert": this.applyInsert(op); break;
      case "delete": this.applyDelete(op); break;
      case "format": this.applyFormat(op); break;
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

    // RGA ordering: scan right from leftPos+1.
    // For same-leftId siblings: if candidate has higher/equal priority, skip it
    // and all its descendants. If lower priority, insert here.
    let insertAt = leftPos + 1;
    while (insertAt < this.nodes.length) {
      const candidate = this.nodes[insertAt];
      if (idEqual(candidate.leftId, leftId)) {
        if (idLess(candidate.id, op.id)) {
          // Our node has higher priority — insert here
          break;
        }
        // candidate has higher or equal priority — skip it and its descendants
        insertAt++;
        while (insertAt < this.nodes.length && !idEqual(this.nodes[insertAt].leftId, leftId)) {
          insertAt++;
        }
      } else {
        break;
      }
    }

    this.nodes.splice(insertAt, 0, newNode);
    this.index.set(this.key(op.id), newNode);
  }

  private applyDelete(op: Op): void {
    const node = this.index.get(this.key(op.id));
    if (!node) return;
    node.deleted = true;
  }

  private applyFormat(op: Op): void {
    const node = this.index.get(this.key(op.id));
    if (!node) return;

    const prevClock = node.attrClock ?? 0;
    const prevSite  = node.attrSite  ?? "";
    const newClock  = op.authClock   ?? 0;
    const newSite   = op.authSite    ?? "";

    // LWW: keep whichever has higher (clock, site)
    const prevID: NodeID = { site: prevSite, clock: prevClock };
    const newID:  NodeID = { site: newSite,  clock: newClock  };
    if (idLess(newID, prevID)) return; // old wins — discard

    node.attrs     = op.attrs ?? {};
    node.attrClock = newClock;
    node.attrSite  = newSite;
  }

  // ---- Merge ----------------------------------------------------------

  /**
   * Integrate a batch of ops. Inserts sorted by clock ascending (causal order).
   * Commutative and associative: merge(A,B) == merge(B,A).
   */
  merge(ops: Op[]): void {
    const inserts = ops
      .filter((o) => o.type === "insert")
      .sort((a, b) => a.id.clock - b.id.clock);
    const others = ops.filter((o) => o.type !== "insert");
    for (const op of inserts) this.apply(op);
    for (const op of others)  this.apply(op);
  }

  // ---- Snapshot -------------------------------------------------------

  snapshot(): Op[] {
    const ops: Op[] = [];
    for (let i = 1; i < this.nodes.length; i++) {
      const n = this.nodes[i];
      ops.push({ type: "insert", id: n.id, leftId: n.leftId, char: n.char });
      if (n.deleted) {
        ops.push({ type: "delete", id: n.id });
      }
      if (n.attrs !== undefined && n.attrClock !== undefined) {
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

  /** Visible text including \n block separators (matches slateToPlainText). */
  text(): string {
    return this.nodes
      .filter((n) => !n.deleted && n.char !== "")
      .map((n) => n.char)
      .join("");
  }

  /** Visible nodes excluding the sentinel root. */
  visibleNodes(): RGANode[] {
    return this.nodes.filter((n) => !n.deleted && n.char !== "");
  }

  /** Visible position (0-indexed) for a node ID, or -1 if deleted/missing. */
  visiblePos(id: NodeID): number {
    let pos = 0;
    for (const n of this.nodes) {
      if (idEqual(n.id, id)) return n.deleted ? -1 : pos;
      if (!n.deleted && n.char !== "") pos++;
    }
    return -1;
  }

  /** Node ID at visible position, or null. */
  idAtPos(pos: number): NodeID | null {
    let cur = 0;
    for (const n of this.nodes) {
      if (n.deleted || n.char === "") continue;
      if (cur === pos) return n.id;
      cur++;
    }
    return null;
  }

  /**
   * The authored left-neighbour ID for a character to be inserted at
   * visible position `pos`. Counts ALL visible nodes including \n.
   */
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
