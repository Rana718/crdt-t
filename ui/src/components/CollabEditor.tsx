"use client";

/**
 * CollabEditor — the main rich-text editor component.
 *
 * Architecture:
 *  - RGA CRDT holds the ground-truth document state on each client
 *  - Slate.js renders and accepts user input
 *  - On local edit: diff old vs new text → generate CRDT ops → send
 *  - On remote ops: apply to RGA → rebuild Slate value from RGA
 *  - Formatting: directly generate format ops, apply to RGA, rebuild Slate
 */

import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  createEditor,
  Editor,
  Range,
  Node,
  type Descendant,
  type BaseEditor,
} from "slate";
import { Slate, Editable, withReact, type ReactEditor } from "slate-react";
import { withHistory } from "slate-history";
import isHotkey from "is-hotkey";

import { RGA, type Op, type Attrs } from "@/crdt/rga";
import {
  CollabClient,
  type CursorInfo,
  type WelcomePayload,
  type OpPayload,
  type PresencePayload,
} from "@/crdt/client";
import {
  rgaToSlate,
  opsForInsert,
  opsForDelete,
  opsForFormat,
  opsForBlockFormat,
} from "@/crdt/slate-bridge";
import { CursorOverlay } from "./CursorOverlay";
import { Toolbar } from "./Toolbar";
import { PresenceBar } from "./PresenceBar";

// ---- Types -----------------------------------------------------------

type CustomElement = { type: string; children: CustomText[] };
type CustomText = {
  text: string;
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
};

declare module "slate" {
  interface CustomTypes {
    Editor: BaseEditor & ReactEditor;
    Element: CustomElement;
    Text: CustomText;
  }
}

// ---- Hotkeys ---------------------------------------------------------

const HOTKEYS: Record<string, string> = {
  "mod+b": "bold",
  "mod+i": "italic",
  "mod+`": "code",
};

// ---- Helpers ---------------------------------------------------------

/** Extract plain text from Slate value, using \n as paragraph separator */
function slateToPlainText(value: Descendant[]): string {
  return value.map((block) => Node.string(block)).join("\n");
}

/**
 * Convert a Slate Point {path: [blockIdx, leafIdx], offset} to the
 * corresponding index in rga.visibleNodes() — which counts \n terminator
 * nodes between blocks.
 *
 * Editor.string() does NOT count \n separators, so a raw Editor.string()
 * length cannot be used as a direct index into rga.visibleNodes().
 * This function adds one for each block-separator \n that precedes the point.
 */
function slatePointToRGAOffset(
  editorChildren: Descendant[],
  path: number[],
  offset: number
): number {
  const blockIdx = path[0];
  let rgaOffset = 0;
  for (let bi = 0; bi < blockIdx; bi++) {
    const block = editorChildren[bi] as { children: { text: string }[] };
    rgaOffset += block.children.reduce((s, l) => s + l.text.length, 0);
    rgaOffset += 1; // \n terminator node for this block in the RGA
  }
  // Chars within the current block up to the point
  const curBlock = editorChildren[blockIdx] as { children: { text: string }[] };
  if (curBlock) {
    const leafIdx = path[1] ?? 0;
    for (let li = 0; li < leafIdx; li++) {
      rgaOffset += curBlock.children[li]?.text.length ?? 0;
    }
    rgaOffset += offset;
  }
  return rgaOffset;
}

/**
 * After a \n insert op is applied to the RGA, check whether the very next
 * \n in the visible sequence carries block formatting (heading / list).
 * If so, transfer the block type to the newly-inserted \n so the first half
 * of the split block retains its style:
 *   - Heading: first half keeps heading; second half becomes paragraph.
 *   - List: both halves keep the list type (Enter = new list item).
 *
 * The generated format ops are applied to `rga` immediately and returned
 * so they can be sent to peers.
 */
function applyNlInheritance(
  rga: RGA,
  insertedOps: Op[],
  site: string,
  clockRef: { value: number }
): Op[] {
  const inherited: Op[] = [];
  const visible = rga.visibleNodes();

  for (const op of insertedOps) {
    if (op.type !== "insert" || op.char !== "\n") continue;

    // Locate the newly-inserted \n in the visible sequence
    const newNlIdx = visible.findIndex(
      (n) => n.id.site === op.id.site && n.id.clock === op.id.clock
    );
    if (newNlIdx < 0) continue;

    // Find the first existing \n after this one (no \n in between means same block)
    let nextNlIdx = -1;
    for (let i = newNlIdx + 1; i < visible.length; i++) {
      if (visible[i].char === "\n") { nextNlIdx = i; break; }
    }
    if (nextNlIdx < 0) continue;

    const nextNl = visible[nextNlIdx];
    // Only inherit if the adjacent \n actually has block-level formatting
    if (!nextNl.attrs || (!nextNl.attrs.heading && !nextNl.attrs.list)) continue;

    // Build attrs to copy to the new \n
    const blockAttrs: Attrs = {};
    if (nextNl.attrs.heading) blockAttrs.heading = nextNl.attrs.heading;
    else if (nextNl.attrs.list) blockAttrs.list = true;

    const fmtNew: Op = {
      type: "format",
      id: op.id,
      attrs: blockAttrs,
      authClock: ++clockRef.value,
      authSite: site,
    };
    rga.apply(fmtNew);
    inherited.push(fmtNew);

    // Heading: clear the old \n so the second half becomes a paragraph.
    // List: keep the old \n so both halves are list items.
    if (nextNl.attrs.heading) {
      const fmtOld: Op = {
        type: "format",
        id: nextNl.id,
        attrs: {},                   // empty = paragraph
        authClock: ++clockRef.value,
        authSite: site,
      };
      rga.apply(fmtOld);
      inherited.push(fmtOld);
    }
  }

  return inherited;
}

// ---- Component -------------------------------------------------------

interface Props {
  wsUrl?: string;
  userName?: string;
}

export function CollabEditor({
  wsUrl = "ws://localhost:8080/ws",
  userName,
}: Props) {
  const editor = useMemo(() => withHistory(withReact(createEditor())), []);
  const rgaRef = useRef(new RGA());
  const clientRef = useRef<CollabClient | null>(null);
  const clockRef = useRef({ value: 0 });
  const siteRef = useRef("");
  const nameRef = useRef(userName ?? "Anonymous");
  const suppressDiff = useRef(false); // skip diff when we rebuild from RGA
  const lastTextRef = useRef(""); // last known text for diffing

  const [value, setValue] = useState<Descendant[]>([
    { type: "paragraph", children: [{ text: "" }] },
  ]);
  const [connected, setConnected] = useState(false);
  const [presence, setPresence] = useState<CursorInfo[]>([]);
  const [offlineCount, setOfflineCount] = useState(0);
  const [siteId, setSiteId] = useState("");

  // ---- Rebuild Slate from RGA -----------------------------------------

  const rebuildFromRGA = useCallback(() => {
    const rga = rgaRef.current;
    const newValue = rgaToSlate(rga);
    suppressDiff.current = true;
    // Update Slate's internal state and notify its React context.
    // editor.onChange() always triggers a re-render (Editor.normalize only
    // fires if it actually makes structural changes, missing pure-format updates).
    editor.children = newValue;
    editor.onChange();
    lastTextRef.current = rga.text();
    // Defer reset to a microtask so any async onChange callbacks scheduled
    // by React 18's batching still see suppressDiff = true and skip diffing.
    Promise.resolve().then(() => {
      suppressDiff.current = false;
    });
  }, [editor]);

  // ---- Set up WebSocket client ----------------------------------------

  useEffect(() => {
    const client = new CollabClient(wsUrl);
    clientRef.current = client;

    const removeHandler = client.onMessage((envelope) => {
      if (envelope.type === "welcome") {
        const p = envelope.payload as WelcomePayload;
        client.siteId = p.siteId;
        client.color = p.color;
        siteRef.current = p.siteId;
        setSiteId(p.siteId);
        setConnected(true);

        const rga = rgaRef.current;
        if (p.snapshot && p.snapshot.length > 0) {
          rga.merge(p.snapshot);
        }

        // Sync clock
        for (const op of p.snapshot ?? []) {
          if (op.id.clock > clockRef.current.value) {
            clockRef.current.value = op.id.clock;
          }
        }

        rebuildFromRGA();
      }

      if (envelope.type === "op") {
        const p = envelope.payload as OpPayload;
        if (p.siteId === siteRef.current) return;

        const rga = rgaRef.current;
        rga.merge(p.ops);

        for (const op of p.ops) {
          if (op.id.clock > clockRef.current.value) {
            clockRef.current.value = op.id.clock;
          }
        }

        rebuildFromRGA();
      }

      if (envelope.type === "presence") {
        const p = envelope.payload as PresencePayload;
        setPresence(p.cursors.filter((c) => c.siteId !== siteRef.current));
      }
    });

    const handleOnline = () => {
      setConnected(true);
      setOfflineCount(0);
    };
    const handleOffline = () => setConnected(false);
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);

    client.connect(nameRef.current);

    return () => {
      removeHandler();
      client.disconnect();
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    };
  }, [wsUrl, editor, rebuildFromRGA]);

  // ---- Handle editor changes (text diff) ------------------------------

  const handleChange = useCallback(
    (newValue: Descendant[]) => {
      setValue(newValue);

      if (suppressDiff.current) return;
      if (!siteRef.current) return;

      const rga = rgaRef.current;
      const client = clientRef.current;

      const newText = slateToPlainText(newValue);
      const oldText = lastTextRef.current;

      if (newText !== oldText) {
        const ops = computeDiffOps(rga, oldText, newText, siteRef.current, clockRef.current);
        // After inserting \n (Enter key), transfer block format to new \n so
        // the first half of a split heading/list retains its block type.
        const inheritOps = applyNlInheritance(rga, ops, siteRef.current, clockRef.current);
        const allOps = [...ops, ...inheritOps];
        if (allOps.length > 0) {
          lastTextRef.current = rga.text();
          client?.sendOps(allOps);
          setOfflineCount(client?.queueLength ?? 0);
          // Rebuild Slate so the local view shows the correct block types
          // (e.g. heading-1 stays on first half, paragraph on second half).
          if (inheritOps.length > 0) {
            rebuildFromRGA();
          }
        }
      }

      // Cursor presence — use RGA-aware offsets so cursors land on the
      // correct character even when the document has multiple blocks.
      const { selection } = editor;
      if (selection && client?.connected) {
        try {
          const startPoint = Range.start(selection);
          const endPoint   = Range.end(selection);
          const anchorOff  = slatePointToRGAOffset(newValue, startPoint.path, startPoint.offset);
          const focusOff   = slatePointToRGAOffset(newValue, endPoint.path,   endPoint.offset);
          client.sendCursor(anchorOff, focusOff, nameRef.current);
        } catch {
          // selection may be invalid during rebuild
        }
      }
    },
    // rebuildFromRGA is stable (memoized on editor which is stable)
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [editor, rebuildFromRGA]
  );

  // ---- Keyboard handler ----------------------------------------------

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent) => {
      for (const [hotkey, format] of Object.entries(HOTKEYS)) {
        if (isHotkey(hotkey, event)) {
          event.preventDefault();
          toggleMark(format as keyof Attrs);
          return;
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );

  // ---- Inline formatting (bold, italic, code) -------------------------

  const isMarkActive = (format: keyof Attrs): boolean => {
    const marks = Editor.marks(editor);
    return marks ? !!(marks as Record<string, unknown>)[format] : false;
  };

  const toggleMark = useCallback(
    (format: keyof Attrs) => {
      const isActive = isMarkActive(format);
      const { selection } = editor;

      if (!selection || Range.isCollapsed(selection)) {
        if (isActive) Editor.removeMark(editor, format);
        else Editor.addMark(editor, format, true);
        return;
      }

      // Compute the RGA-visible-node offsets for the selection.
      //
      // Editor.string() does NOT count \n block-separator nodes, so its
      // length is wrong when the selection is in block 1+ (off by the number
      // of preceding \n nodes). slatePointToRGAOffset counts them, giving
      // the correct index into rga.visibleNodes().
      const startPoint = Range.start(selection);
      const endPoint   = Range.end(selection);
      const start = slatePointToRGAOffset(editor.children, startPoint.path, startPoint.offset);
      const end   = slatePointToRGAOffset(editor.children, endPoint.path,   endPoint.offset);
      const len   = end - start;

      const attrs: Attrs = { [format]: !isActive };
      const ops = opsForFormat(rgaRef.current, start, len, attrs, siteRef.current, clockRef.current);

      // Apply to local RGA and rebuild
      for (const op of ops) rgaRef.current.apply(op);
      rebuildFromRGA();

      // Send
      if (clientRef.current) {
        clientRef.current.sendOps(ops);
        setOfflineCount(clientRef.current.queueLength);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [editor, rebuildFromRGA]
  );

  // ---- Block formatting (H1, H2, List, Paragraph) --------------------

  const setBlockType = useCallback(
    (type: string) => {
      const { selection } = editor;
      if (!selection) return;

      // Use the Slate block index (path[0]) — NOT a text-char offset.
      //
      // Editor.string() does NOT count \n block-separator chars, so its
      // length would be off by the number of preceding \n nodes in the RGA.
      // rga.visibleNodes() DOES include \n. Passing the raw text offset as
      // a visibleNodes index targets the wrong \n (the previous block's
      // terminator). Using path[0] lets opsForBlockFormat count \n nodes
      // correctly to find the exact terminator for the cursor's block.
      const blockIdx = Range.start(selection).path[0];

      const ops = opsForBlockFormat(
        rgaRef.current,
        blockIdx,
        type,
        siteRef.current,
        clockRef.current
      );

      // Apply to local RGA
      for (const op of ops) rgaRef.current.apply(op);

      // Rebuild Slate from RGA (ensures correct block types in the UI)
      rebuildFromRGA();

      // Send to peers
      if (clientRef.current) {
        clientRef.current.sendOps(ops);
        setOfflineCount(clientRef.current.queueLength);
      }
    },
    [editor, rebuildFromRGA]
  );

  // ---- Render leaf ---------------------------------------------------

  const renderLeaf = useCallback(
    ({
      attributes,
      children,
      leaf,
    }: {
      attributes: Record<string, unknown>;
      children: React.ReactNode;
      leaf: CustomText;
    }) => {
      let el = children;
      if (leaf.bold) el = <strong>{el}</strong>;
      if (leaf.italic) el = <em>{el}</em>;
      if (leaf.code)
        el = (
          <code className="bg-zinc-100 dark:bg-zinc-800 rounded px-1 font-mono text-sm">
            {el}
          </code>
        );
      return <span {...attributes}>{el}</span>;
    },
    []
  );

  // ---- Render element ------------------------------------------------

  const renderElement = useCallback(
    ({
      attributes,
      children,
      element,
    }: {
      attributes: Record<string, unknown>;
      children: React.ReactNode;
      element: CustomElement;
    }) => {
      switch (element.type) {
        case "heading-1":
          return (
            <h1 className="text-3xl font-bold my-3" {...attributes}>
              {children}
            </h1>
          );
        case "heading-2":
          return (
            <h2 className="text-2xl font-semibold my-2" {...attributes}>
              {children}
            </h2>
          );
        case "list-item":
          // Slate requires {attributes} (which contains the DOM ref and
          // data-slate-* markers) on the OUTERMOST rendered element.
          // Wrapping in <ul> and putting attributes on an inner <li> breaks
          // Slate's node lookup. Use a styled <div> with a CSS bullet instead.
          return (
            <div
              className="flex items-baseline gap-2 my-0.5 ml-4 leading-relaxed"
              {...attributes}
            >
              <span
                className="flex-shrink-0 w-1.5 h-1.5 rounded-full bg-zinc-600 dark:bg-zinc-300 mt-[0.45em]"
                aria-hidden="true"
                contentEditable={false}
              />
              <span>{children}</span>
            </div>
          );
        default:
          return (
            <p className="my-1 leading-relaxed" {...attributes}>
              {children}
            </p>
          );
      }
    },
    []
  );

  // ---- Render --------------------------------------------------------

  return (
    <div className="flex flex-col h-full bg-white dark:bg-zinc-900">
      {/* Status bar */}
      <div className="flex items-center gap-3 px-4 py-2 bg-zinc-50 dark:bg-zinc-800 border-b border-zinc-200 dark:border-zinc-700 text-sm">
        <span
          className={`inline-flex items-center gap-1.5 font-medium ${
            connected ? "text-green-600" : "text-red-500"
          }`}
        >
          <span
            className={`w-2 h-2 rounded-full ${
              connected ? "bg-green-500 animate-pulse" : "bg-red-500"
            }`}
          />
          {connected ? "Live" : "Offline"}
        </span>
        {offlineCount > 0 && (
          <span className="text-amber-600 dark:text-amber-400">
            {offlineCount} op{offlineCount > 1 ? "s" : ""} queued
          </span>
        )}
        {siteId && (
          <span className="text-zinc-400 text-xs ml-auto font-mono">
            {siteId.slice(-8)}
          </span>
        )}
      </div>

      {/* Presence */}
      <PresenceBar presence={presence} />

      {/* Toolbar */}
      <Toolbar
        editor={editor}
        onToggleMark={toggleMark}
        onSetBlock={setBlockType}
        isMarkActive={isMarkActive}
      />

      {/* Editor */}
      <div className="flex-1 overflow-auto px-8 py-6 max-w-4xl mx-auto w-full">
        <Slate editor={editor} initialValue={value} onChange={handleChange}>
          <div className="relative">
            <CursorOverlay editor={editor} cursors={presence} />
            <Editable
              className="outline-none min-h-[60vh] text-zinc-900 dark:text-zinc-100 text-base leading-relaxed"
              renderLeaf={renderLeaf as (props: unknown) => React.ReactElement}
              renderElement={renderElement as (props: unknown) => React.ReactElement}
              onKeyDown={handleKeyDown}
              placeholder="Start typing… others will see your changes in real time."
              spellCheck
              autoFocus
            />
          </div>
        </Slate>
      </div>
    </div>
  );
}

// ---- Text diff → CRDT ops -------------------------------------------

/**
 * Computes the minimal set of insert/delete CRDT ops to transform oldText
 * into newText. Uses simple prefix/suffix matching.
 * IMPORTANT: This function applies ops to the RGA as it goes.
 */
function computeDiffOps(
  rga: RGA,
  oldText: string,
  newText: string,
  site: string,
  clockRef: { value: number }
): Op[] {
  // Find common prefix
  let prefixLen = 0;
  while (
    prefixLen < oldText.length &&
    prefixLen < newText.length &&
    oldText[prefixLen] === newText[prefixLen]
  ) {
    prefixLen++;
  }

  // Find common suffix (not overlapping with prefix)
  let suffixLen = 0;
  while (
    suffixLen < oldText.length - prefixLen &&
    suffixLen < newText.length - prefixLen &&
    oldText[oldText.length - 1 - suffixLen] ===
      newText[newText.length - 1 - suffixLen]
  ) {
    suffixLen++;
  }

  const deleteCount = oldText.length - prefixLen - suffixLen;
  const insertText = newText.slice(prefixLen, newText.length - suffixLen);

  const ops: Op[] = [];

  // Generate and apply delete ops
  if (deleteCount > 0) {
    const delOps = opsForDelete(rga, prefixLen, deleteCount);
    for (const op of delOps) rga.apply(op);
    ops.push(...delOps);
  }

  // Generate and apply insert ops
  if (insertText.length > 0) {
    const insOps = opsForInsert(rga, insertText, prefixLen, site, clockRef);
    for (const op of insOps) rga.apply(op);
    ops.push(...insOps);
  }

  return ops;
}
