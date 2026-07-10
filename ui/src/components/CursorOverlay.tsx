"use client";

/**
 * CursorOverlay renders remote users' cursor carets in the editor.
 *
 * Cursor anchor/focus values are offsets into the visible character sequence
 * as produced by Editor.string() — block separators (paragraph breaks) are
 * NOT counted, only actual text characters.
 *
 * We convert that flat offset to a Slate Point and then call
 * ReactEditor.toDOMRange() so we get pixel-accurate positions using the
 * same machinery Slate uses for its own selection caret.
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
 * Converts a flat character offset (block separators NOT counted — matches
 * how Editor.string() / Editor.string() counts chars) into a Slate Point
 * { path: [blockIdx, leafIdx], offset: leafOffset }.
 */
function charOffsetToPoint(
  editor: Editor,
  charOffset: number
): { path: [number, number]; offset: number } | null {
  let remaining = charOffset;

  for (let bi = 0; bi < editor.children.length; bi++) {
    const block = editor.children[bi] as { children: { text: string }[] };
    const leaves = block.children;
    let leafStart = 0;

    for (let li = 0; li < leaves.length; li++) {
      const leafLen = leaves[li].text.length;
      if (remaining <= leafStart + leafLen) {
        return { path: [bi, li], offset: remaining - leafStart };
      }
      leafStart += leafLen;
    }

    // Block exhausted — move past it (no \n separator counted, matching
    // how the sender computed the offset via Editor.string).
    remaining -= leafStart;
    if (remaining <= 0) {
      // Clamp to end of this block
      const lastLi = Math.max(0, leaves.length - 1);
      return { path: [bi, lastLi], offset: leaves[lastLi]?.text.length ?? 0 };
    }
  }

  // charOffset is past the end — clamp to document end
  const lastBi = editor.children.length - 1;
  if (lastBi >= 0) {
    const lastBlock = editor.children[lastBi] as {
      children: { text: string }[];
    };
    const lastLi = Math.max(0, lastBlock.children.length - 1);
    return {
      path: [lastBi, lastLi],
      offset: lastBlock.children[lastLi]?.text.length ?? 0,
    };
  }
  return null;
}

export function CursorOverlay({ editor, cursors }: Props) {
  const [rects, setRects] = useState<CursorRect[]>([]);

  useEffect(() => {
    if (cursors.length === 0) {
      setRects([]);
      return;
    }

    // Defer to the next paint so the DOM reflects the latest editor content
    const frameId = requestAnimationFrame(() => {
      const computed: CursorRect[] = [];

      for (const cursor of cursors) {
        try {
          const slatePoint = charOffsetToPoint(editor, cursor.anchor);
          if (!slatePoint) continue;

          const point = { path: slatePoint.path, offset: slatePoint.offset };

          // Use Slate's own DOM-range API for pixel-accurate positions
          const domRange = ReactEditor.toDOMRange(editor as ReactEditor, {
            anchor: point,
            focus: point,
          });

          const domEditor = ReactEditor.toDOMNode(
            editor as ReactEditor,
            editor
          );
          const domRect = domRange.getBoundingClientRect();
          const editorRect = domEditor.getBoundingClientRect();

          // Skip zero-size rects (collapsed, off-screen, etc.)
          if (domRect.width === 0 && domRect.height === 0) continue;

          computed.push({
            top: domRect.top - editorRect.top,
            left: domRect.left - editorRect.left,
            height: Math.max(domRect.height, 20),
            info: cursor,
          });
        } catch {
          // Position may be stale or editor not yet mounted — skip silently
        }
      }

      setRects(computed);
    });

    return () => cancelAnimationFrame(frameId);
    // Re-run whenever cursors change OR after editor content changes
    // (editor.children is a new reference after each rebuild, so this
    //  correctly re-computes cursor positions after remote edits land).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cursors, editor, editor.children]);

  if (rects.length === 0) return null;

  return (
    <div
      className="pointer-events-none absolute inset-0 overflow-hidden"
      aria-hidden
    >
      {rects.map((r) => (
        <React.Fragment key={r.info.siteId}>
          {/* Caret line */}
          <div
            className="absolute w-0.5 rounded-sm"
            style={{
              top: r.top,
              left: r.left,
              height: r.height,
              backgroundColor: r.info.color,
            }}
          />
          {/* Name label above the caret */}
          <div
            className="absolute text-[10px] text-white px-1 py-px rounded-sm whitespace-nowrap font-medium select-none"
            style={{
              top: Math.max(0, r.top - 20),
              left: r.left,
              backgroundColor: r.info.color,
            }}
          >
            {r.info.name}
          </div>
        </React.Fragment>
      ))}
    </div>
  );
}
