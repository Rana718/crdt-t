/**
 * Slate ↔ RGA bridge.
 *
 * BLOCK TYPE MODEL
 * ────────────────
 * Block type is stored on the \n node that PRECEDES the block.
 * The first block (no preceding \n) uses a special root node tracked
 * separately — see `rootBlockType` field on RGA (we use a convention:
 * we store it on the sentinel ZERO node's attrs via a format op).
 *
 * Actually simpler: we store block type on the \n that ENDS a block
 * (original model) BUT we use a single `blockType` string field instead
 * of separate `heading`/`list` booleans. This way:
 *   - \n.attrs.blockType = "list-item" | "heading-1" | "heading-2" | undefined
 *   - undefined/missing = "paragraph"
 *   - No phantom \n insertion — we only insert \n when user presses Enter
 *   - opsForBlockFormat formats the \n that terminates the block, or inserts
 *     one if the last block has none (with idempotency guard)
 *   - Enter (new \n) gets blockType copied from the split block's terminator
 *     ONLY via a simple inheritance in handleChange
 *
 * CURSOR OFFSETS
 * ──────────────
 * Offsets count ALL visible nodes including \n separators.
 */

import type { Descendant, Text, Element } from "slate";
import { RGA, ZERO_ID, type Op, type NodeID, type Attrs } from "./rga";

// ---- Slate value reconstruction from RGA ----------------------------

export function rgaToSlate(rga: RGA): Descendant[] {
  const visible = rga.visibleNodes();
  if (visible.length === 0) {
    return [{ type: "paragraph", children: [{ text: "" }] } as Element];
  }

  const paragraphs: Descendant[] = [];
  let currentChildren: Text[] = [];
  let currentAttrs: Attrs = {};
  let currentChars: string[] = [];

  const flushRun = () => {
    if (currentChars.length === 0) return;
    const leaf: Record<string, unknown> = { text: currentChars.join("") };
    if (currentAttrs.bold)   leaf.bold   = true;
    if (currentAttrs.italic) leaf.italic = true;
    if (currentAttrs.code)   leaf.code   = true;
    currentChildren.push(leaf as Text);
    currentChars = [];
  };

  const flushBlock = (blockType: string) => {
    flushRun();
    if (currentChildren.length === 0) currentChildren = [{ text: "" }];
    paragraphs.push({ type: blockType, children: currentChildren } as Element);
    currentChildren = [];
    currentAttrs    = {};
  };

  for (const node of visible) {
    if (node.char === "\n") {
      // \n carries the block type of the block it terminates
      const bt = (node.attrs as Record<string, unknown>)?.blockType as string | undefined;
      flushBlock(bt ?? "paragraph");
      continue;
    }

    const a: Attrs = node.attrs ?? {};
    const sameAttrs =
      !!a.bold   === !!currentAttrs.bold   &&
      !!a.italic === !!currentAttrs.italic &&
      !!a.code   === !!currentAttrs.code;

    if (!sameAttrs) {
      flushRun();
      currentAttrs = { bold: a.bold, italic: a.italic, code: a.code };
    }
    currentChars.push(node.char);
  }

  // Final block — always paragraph (no \n = no block type set)
  flushBlock("paragraph");

  return paragraphs.length > 0
    ? paragraphs
    : [{ type: "paragraph", children: [{ text: "" }] } as Element];
}

// ---- Insert ops -----------------------------------------------------

export function opsForInsert(
  rga: RGA,
  text: string,
  atVisiblePos: number,
  site: string,
  clockRef: { value: number },
  inlineAttrs?: Attrs
): Op[] {
  const ops: Op[] = [];
  let leftId: NodeID = rga.leftIdOf(atVisiblePos);

  for (const char of text) {
    const id: NodeID = { site, clock: ++clockRef.value };
    ops.push({ type: "insert", id, leftId, char });
    if (char !== "\n" && inlineAttrs && hasInlineAttrs(inlineAttrs)) {
      ops.push({
        type: "format", id,
        attrs: pickInlineAttrs(inlineAttrs),
        authClock: id.clock, authSite: site,
      });
    }
    leftId = id;
  }
  return ops;
}

// ---- Delete ops -----------------------------------------------------

export function opsForDelete(rga: RGA, startPos: number, length: number): Op[] {
  const ops: Op[] = [];
  const visible = rga.visibleNodes();
  for (let i = startPos; i < startPos + length && i < visible.length; i++) {
    ops.push({ type: "delete", id: visible[i].id });
  }
  return ops;
}

// ---- Inline format ops (bold / italic / code) -----------------------

export function opsForFormat(
  rga: RGA,
  startPos: number,
  length: number,
  attrs: Attrs,
  site: string,
  clockRef: { value: number }
): Op[] {
  const ops: Op[] = [];
  const visible = rga.visibleNodes();
  for (let i = startPos; i < startPos + length && i < visible.length; i++) {
    const node = visible[i];
    if (node.char === "\n") continue; // \n only carries blockType, not inline attrs

    const existing = node.attrs ?? {};
    const merged: Attrs = {
      bold:   attrs.bold   !== undefined ? attrs.bold   : existing.bold,
      italic: attrs.italic !== undefined ? attrs.italic : existing.italic,
      code:   attrs.code   !== undefined ? attrs.code   : existing.code,
    };
    if (!merged.bold)   delete merged.bold;
    if (!merged.italic) delete merged.italic;
    if (!merged.code)   delete merged.code;

    ops.push({
      type: "format", id: node.id, attrs: merged,
      authClock: ++clockRef.value, authSite: site,
    });
  }
  return ops;
}

// ---- Block-type format ops ------------------------------------------

/**
 * Set block type on the \n terminator of the block containing RGA position
 * `cursorRGAOffset`. This is more reliable than using blockIdx because after
 * concurrent edits, blockIdx on sender ≠ blockIdx on receiver for the same
 * logical block. Using the cursor's RGA offset identifies the exact \n.
 *
 * `cursorRGAOffset` is the index into visibleNodes() where the cursor is.
 * We scan forward from there to find the next \n (the block terminator).
 */
export function opsForBlockFormat(
  rga: RGA,
  cursorRGAOffset: number,
  blockType: string,
  site: string,
  clockRef: { value: number }
): Op[] {
  const visible = rga.visibleNodes();

  // Find the \n that terminates the block containing cursorRGAOffset
  // Scan forward from cursorRGAOffset to find the next \n
  let nlNode: (typeof visible)[number] | null = null;
  for (let i = cursorRGAOffset; i < visible.length; i++) {
    if (visible[i].char === "\n") { nlNode = visible[i]; break; }
  }

  const attrs: Attrs = {};
  if (blockType !== "paragraph") (attrs as Record<string, unknown>).blockType = blockType;

  if (nlNode) {
    return [{
      type: "format", id: nlNode.id, attrs,
      authClock: ++clockRef.value, authSite: site,
    }];
  }

  // No \n after cursor — this is the last block
  if (blockType === "paragraph") return [];

  // Idempotency: last visible node already a \n?
  const lastNode = visible.length > 0 ? visible[visible.length - 1] : null;
  if (lastNode?.char === "\n") {
    return [{
      type: "format", id: lastNode.id, attrs,
      authClock: ++clockRef.value, authSite: site,
    }];
  }

  // Insert \n terminator then format it
  const leftId: NodeID = lastNode ? lastNode.id : ZERO_ID;
  const id: NodeID = { site, clock: ++clockRef.value };
  return [
    { type: "insert", id, leftId, char: "\n" },
    { type: "format", id, attrs, authClock: ++clockRef.value, authSite: site },
  ];
}

/**
 * When Enter is pressed inside a formatted block, the new \n needs to
 * inherit the block type so the first half keeps its style.
 *
 * Called AFTER computeDiffOps has applied the new \n to the RGA.
 *
 * Rules:
 *   - New \n lands BEFORE existing \n(blockType): copy blockType to new \n,
 *     clear existing \n for heading (second half → paragraph), keep for list.
 *   - New \n lands AFTER existing \n(blockType=list): new \n gets list too
 *     (Enter at end of list item = new list item), BUT only if prev block
 *     had content (empty list + Enter = exit list).
 */
export function opsForNlInheritance(
  rga: RGA,
  insertedOps: Op[],
  site: string,
  clockRef: { value: number }
): Op[] {
  const inherited: Op[] = [];

  for (const op of insertedOps) {
    if (op.type !== "insert" || op.char !== "\n") continue;

    const visible = rga.visibleNodes();
    const newNlIdx = visible.findIndex(
      n => n.id.site === op.id.site && n.id.clock === op.id.clock
    );
    if (newNlIdx < 0) continue;

    // Case A: next \n has blockType → new \n is splitting a formatted block
    let nextNlIdx = -1;
    for (let i = newNlIdx + 1; i < visible.length; i++) {
      if (visible[i].char === "\n") { nextNlIdx = i; break; }
    }
    if (nextNlIdx >= 0) {
      const nextNl = visible[nextNlIdx];
      const bt = (nextNl.attrs as Record<string, unknown>)?.blockType as string | undefined;
      if (bt) {
        // Copy to new \n
        const fmtNew: Op = {
          type: "format", id: op.id,
          attrs: { blockType: bt } as Attrs,
          authClock: ++clockRef.value, authSite: site,
        };
        rga.apply(fmtNew);
        inherited.push(fmtNew);

        // Heading: clear second half
        if (bt === "heading-1" || bt === "heading-2") {
          const fmtOld: Op = {
            type: "format", id: nextNl.id, attrs: {} as Attrs,
            authClock: ++clockRef.value, authSite: site,
          };
          rga.apply(fmtOld);
          inherited.push(fmtOld);
        }
        // List: leave second half as list-item (already has blockType)
        continue;
      }
    }

    // Case B: prev \n has blockType=list-item → Enter at end of list block
    let prevNlIdx = -1;
    for (let i = newNlIdx - 1; i >= 0; i--) {
      if (visible[i].char === "\n") { prevNlIdx = i; break; }
    }
    if (prevNlIdx >= 0) {
      const prevNl = visible[prevNlIdx];
      const bt = (prevNl.attrs as Record<string, unknown>)?.blockType as string | undefined;
      if (bt === "list-item") {
        // Only if prev block had content
        const hasContent = visible.slice(prevNlIdx + 1, newNlIdx).some(n => n.char !== "\n");
        if (hasContent) {
          const fmtNew: Op = {
            type: "format", id: op.id,
            attrs: { blockType: "list-item" } as Attrs,
            authClock: ++clockRef.value, authSite: site,
          };
          rga.apply(fmtNew);
          inherited.push(fmtNew);
        }
        // Empty list item + Enter → paragraph (no op needed)
      }
    }
  }

  return inherited;
}

// ---- Helpers --------------------------------------------------------

export function hasInlineAttrs(a: Attrs): boolean {
  return !!(a.bold || a.italic || a.code);
}

function pickInlineAttrs(a: Attrs): Attrs {
  const r: Attrs = {};
  if (a.bold)   r.bold   = true;
  if (a.italic) r.italic = true;
  if (a.code)   r.code   = true;
  return r;
}
