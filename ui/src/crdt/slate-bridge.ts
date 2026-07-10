/**
 * Slate ↔ RGA bridge.
 *
 * Converts Slate editor operations to CRDT ops (for sending) and
 * converts incoming CRDT ops back to Slate node updates (for applying).
 *
 * The document model used by Slate is a tree; we flatten it to a single
 * sequence of leaf characters for the CRDT, then reconstruct a Slate-
 * compatible value from the CRDT state when needed.
 */

import type { Descendant, Text, Element } from "slate";
import { RGA, ZERO_ID, type Op, type NodeID, type Attrs } from "./rga";

// ---- Slate value reconstruction from RGA ----------------------------

/**
 * Rebuild a minimal Slate value from the RGA's visible node sequence.
 *
 * We produce a flat array of paragraphs/headings/list-items, where
 * formatting runs are grouped into Slate leaf Text nodes.
 * Newline characters split paragraphs. Block-level attrs (heading, list)
 * are stored on the newline node that *ends* the block.
 */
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
    if (currentChars.length > 0) {
      const leaf: Record<string, unknown> = { text: currentChars.join("") };
      if (currentAttrs.bold) leaf.bold = true;
      if (currentAttrs.italic) leaf.italic = true;
      if (currentAttrs.code) leaf.code = true;
      currentChildren.push(leaf as Text);
      currentChars = [];
    }
  };

  const flushParagraph = (blockAttrs?: Attrs) => {
    flushRun();
    if (currentChildren.length === 0) {
      currentChildren = [{ text: "" }];
    }

    let blockType = "paragraph";
    if (blockAttrs?.heading === 1) blockType = "heading-1";
    else if (blockAttrs?.heading === 2) blockType = "heading-2";
    else if (blockAttrs?.list) blockType = "list-item";

    paragraphs.push({ type: blockType, children: currentChildren } as Element);
    currentChildren = [];
    currentAttrs = {};
  };

  for (const node of visible) {
    if (node.char === "\n") {
      // The newline node carries block-level attrs for the paragraph it terminates
      flushParagraph(node.attrs);
      continue;
    }

    const a: Attrs = node.attrs ?? {};
    const sameAttrs =
      !!a.bold === !!currentAttrs.bold &&
      !!a.italic === !!currentAttrs.italic &&
      !!a.code === !!currentAttrs.code;

    if (!sameAttrs) {
      flushRun();
      currentAttrs = { bold: a.bold, italic: a.italic, code: a.code };
    }
    currentChars.push(node.char);
  }

  // Flush final paragraph (text after the last \n, or all text if no \n)
  flushParagraph();

  return paragraphs.length > 0
    ? paragraphs
    : [{ type: "paragraph", children: [{ text: "" }] } as Element];
}

// ---- Generate insert ops for a string at a position -----------------

export function opsForInsert(
  rga: RGA,
  text: string,
  atVisiblePos: number,
  site: string,
  clockRef: { value: number },
  attrs?: Attrs
): Op[] {
  const ops: Op[] = [];
  let leftId: NodeID = rga.leftIdOf(atVisiblePos);

  for (const char of text) {
    const id: NodeID = { site, clock: ++clockRef.value };
    const op: Op = { type: "insert", id, leftId, char };
    ops.push(op);

    if (attrs && Object.keys(attrs).length > 0) {
      ops.push({
        type: "format",
        id,
        attrs,
        authClock: id.clock,
        authSite: site,
      });
    }
    leftId = id;
  }
  return ops;
}

// ---- Generate delete ops for a range --------------------------------

export function opsForDelete(
  rga: RGA,
  startPos: number,
  length: number
): Op[] {
  const ops: Op[] = [];
  // Collect all IDs first, then generate delete ops.
  // This avoids position-shift confusion.
  const visible = rga.visibleNodes();
  for (let i = startPos; i < startPos + length && i < visible.length; i++) {
    ops.push({ type: "delete", id: visible[i].id });
  }
  return ops;
}

// ---- Generate format ops for a range --------------------------------

export function opsForFormat(
  rga: RGA,
  startPos: number,
  length: number,
  attrs: Attrs,
  site: string,
  clockRef: { value: number }
): Op[] {
  const ops: Op[] = [];
  const snap = rga.visibleNodes();
  for (let i = startPos; i < startPos + length && i < snap.length; i++) {
    // Merge new attrs with existing inline attrs on this node.
    // We send the full resulting attrs so the receiver can replace cleanly.
    const existing = snap[i].attrs ?? {};
    const merged: Attrs = {
      bold: attrs.bold !== undefined ? attrs.bold : existing.bold,
      italic: attrs.italic !== undefined ? attrs.italic : existing.italic,
      code: attrs.code !== undefined ? attrs.code : existing.code,
    };
    // Preserve block-level attrs if they exist on this node (shouldn't on non-\n)
    if (existing.heading) merged.heading = existing.heading;
    if (existing.list) merged.list = existing.list;

    // Clean up false values
    if (!merged.bold) delete merged.bold;
    if (!merged.italic) delete merged.italic;
    if (!merged.code) delete merged.code;

    ops.push({
      type: "format",
      id: snap[i].id,
      attrs: merged,
      authClock: ++clockRef.value,
      authSite: site,
    });
  }
  return ops;
}

// ---- Generate block-type format ops ---------------------------------

/**
 * Sets block-level attributes on the \n node that terminates Slate block
 * number `blockIdx` (zero-based, from `Range.start(selection).path[0]`).
 *
 * ─── Why blockIdx instead of a text-char offset? ───────────────────────
 * `Editor.string()` returns text WITHOUT counting \n block-separator chars,
 * so a cursor at the start of block 2 gives offset = len(block1_text).
 * But `rga.visibleNodes()` INCLUDES \n nodes. If we use the text offset as
 * a direct array index, we target the wrong \n (the one that terminates
 * block 1 instead of block 2). Using the Slate block index and counting \n
 * nodes avoids this mismatch entirely.
 *
 * Block attrs are mutually exclusive: heading (1/2), list. Setting one
 * clears the others by always sending a complete replacement attrs object.
 */
export function opsForBlockFormat(
  rga: RGA,
  blockIdx: number,   // Slate path[0] — which block the cursor is in
  blockType: string,
  site: string,
  clockRef: { value: number }
): Op[] {
  const visible = rga.visibleNodes();

  // The k-th \n in the visible sequence is the terminator for Slate block k.
  // Count \n nodes to find the one that terminates block `blockIdx`.
  let blockCount = 0;
  let nlIndex = -1;
  for (let i = 0; i < visible.length; i++) {
    if (visible[i].char === "\n") {
      if (blockCount === blockIdx) {
        nlIndex = i;
        break;
      }
      blockCount++;
    }
  }

  // Block attrs: mutually exclusive — always send a full replacement
  const attrs: Attrs = {};
  if (blockType === "heading-1") attrs.heading = 1;
  else if (blockType === "heading-2") attrs.heading = 2;
  else if (blockType === "list-item") attrs.list = true;
  // "paragraph" keeps attrs = {} which clears all block-level formatting

  if (nlIndex >= 0) {
    // Found the terminating \n — format it in place
    return [
      {
        type: "format",
        id: visible[nlIndex].id,
        attrs,
        authClock: ++clockRef.value,
        authSite: site,
      },
    ];
  }

  // The last block has no trailing \n (rgaToSlate handles it with a final
  // flushParagraph). Insert a \n after the last visible node, then format it.
  const leftId =
    visible.length > 0 ? visible[visible.length - 1].id : ZERO_ID;
  const id: NodeID = { site, clock: ++clockRef.value };
  return [
    { type: "insert", id, leftId, char: "\n" },
    {
      type: "format",
      id,
      attrs,
      authClock: ++clockRef.value,
      authSite: site,
    },
  ];
}
