"use client";

/**
 * CursorOverlay — renders remote users' cursor carets.
 *
 * OFFSET PROTOCOL
 * ───────────────
 * Cursor anchor/focus values are indices into rga.visibleNodes(), which
 * includes \n block-separator nodes. The sender computes them via
 * slatePointToRGAOffset (adds 1 per preceding block for the \n terminator).
 *
 * We convert back to a Slate Point by counting block text lengths + 1 per
 * block boundary (\n), then call ReactEditor.toDOMRange for pixel positions.
 */

import React, { useEffect, useState } from "react";
import type { Editor } from "slate";
import { ReactEditor } from "slate-react";
import type { CursorInfo } from "@/crdt/client";

interface Props {
  editor: Editor;
  cursors: CursorInfo[];
}

interface CursorRect {
  top: number;
  left: number;
  height: number;
  info: CursorInfo;
}

/**
 * Convert a flat RGA offset (counts \n separator nodes) to a Slate Point.
 *
 * Algorithm:
 *   For each block:
 *     blockLen = total text chars in that block (not counting \n)
 *     if remaining <= blockLen → point is inside this block
 *     else subtract (blockLen + 1) for the \n separator and move to next block
 */
function rgaOffsetToSlatePoint(
  editor: Editor,
  rgaOffset: number
): { path: [number, number]; offset: number } | null {
  let remaining = rgaOffset;

  for (let bi = 0; bi < editor.children.length; bi++) {
    const block = editor.children[bi] as { children: { text: string }[] };
    const leaves = block.children;

    // Total text length of this block (no \n)
    const blockLen = leaves.reduce((s, l) => s + l.text.length, 0);

    if (remaining <= blockLen) {
      // Point is inside this block — find the right leaf
      let leafStart = 0;
      for (let li = 0; li < leaves.length; li++) {
        const leafLen = leaves[li].text.length;
        if (remaining <= leafStart + leafLen) {
          return { path: [bi, li], offset: remaining - leafStart };
        }
        leafStart += leafLen;
      }
      // Clamp to end of last leaf
      const lastLi = Math.max(0, leaves.length - 1);
      return { path: [bi, lastLi], offset: leaves[lastLi]?.text.length ?? 0 };
    }

    // Consume block text + the \n separator
    remaining -= blockLen + 1;

    if (remaining < 0) {
      // Was exactly at the \n boundary — clamp to end of this block
      const lastLi = Math.max(0, leaves.length - 1);
      return { path: [bi, lastLi], offset: leaves[lastLi]?.text.length ?? 0 };
    }
  }

  // Past end of document — clamp to last position
  const lastBi = editor.children.length - 1;
  if (lastBi >= 0) {
    const lastBlock = editor.children[lastBi] as { children: { text: string }[] };
    const lastLi = Math.max(0, lastBlock.children.length - 1);
    return { path: [lastBi, lastLi], offset: lastBlock.children[lastLi]?.text.length ?? 0 };
  }
  return null;
}

export function CursorOverlay({ editor, cursors }: Props) {
  const [rects, setRects] = useState<CursorRect[]>([]);

  useEffect(() => {
    if (cursors.length === 0) { setRects([]); return; }

    const frameId = requestAnimationFrame(() => {
      const computed: CursorRect[] = [];

      for (const cursor of cursors) {
        try {
          const slatePoint = rgaOffsetToSlatePoint(editor, cursor.anchor);
          if (!slatePoint) continue;

          const point = { path: slatePoint.path, offset: slatePoint.offset };
          const domRange = ReactEditor.toDOMRange(editor as ReactEditor, {
            anchor: point, focus: point,
          });

          const domEditor  = ReactEditor.toDOMNode(editor as ReactEditor, editor);
          const domRect    = domRange.getBoundingClientRect();
          const editorRect = domEditor.getBoundingClientRect();

          if (domRect.width === 0 && domRect.height === 0) continue;

          computed.push({
            top:    domRect.top  - editorRect.top,
            left:   domRect.left - editorRect.left,
            height: Math.max(domRect.height, 20),
            info:   cursor,
          });
        } catch {
          // Stale position or editor not mounted — skip
        }
      }

      setRects(computed);
    });

    return () => cancelAnimationFrame(frameId);
    // Re-run when cursors change or editor content changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cursors, editor, editor.children]);

  if (rects.length === 0) return null;

  return (
    <div className="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden>
      {rects.map((r) => (
        <React.Fragment key={r.info.siteId}>
          <div
            className="absolute w-0.5 rounded-sm"
            style={{ top: r.top, left: r.left, height: r.height, backgroundColor: r.info.color }}
          />
          <div
            className="absolute text-[10px] text-white px-1 py-px rounded-sm whitespace-nowrap font-medium select-none"
            style={{ top: Math.max(0, r.top - 20), left: r.left, backgroundColor: r.info.color }}
          >
            {r.info.name}
          </div>
        </React.Fragment>
      ))}
    </div>
  );
}
