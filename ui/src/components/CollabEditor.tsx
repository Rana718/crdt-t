"use client";

/**
 * CollabEditor — main rich-text collaborative editor.
 *
 * Data flow:
 *   Local keystroke  → Slate onChange → diff text → CRDT ops → send to server
 *   Remote op        → apply to RGA → rebuild Slate value from RGA
 *   Format (hotkey)  → CRDT format ops → apply to RGA → rebuild Slate
 *
 * Critical invariants maintained throughout:
 *   1. rga.text() always equals slateToPlainText(editor.children)
 *   2. lastTextRef always equals rga.text() after any mutation
 *   3. suppressDiff is true during any programmatic Slate rebuild
 *   4. Pending inline marks (from collapsed-cursor toggles) are tracked in
 *      pendingMarksRef and applied when the next character is inserted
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
  opsForNlInheritance,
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

const HOTKEYS: Record<string, keyof Attrs> = {
  "mod+b": "bold",
  "mod+i": "italic",
  "mod+`": "code",
};

// ---- Plain-text helpers ---------------------------------------------

/**
 * Extract plain text from Slate value using \n as block separator.
 * This matches rga.text() exactly — both count \n nodes.
 */
function slateToPlainText(value: Descendant[]): string {
  return value.map((block) => Node.string(block)).join("\n");
}

/**
 * Convert a Slate {path:[blockIdx,leafIdx], offset} point to an index into
 * rga.visibleNodes() (which includes \n block-separator nodes).
 *
 * Slate leaf offsets only count characters within the block; they don't
 * count the \n separator nodes between blocks. So we add 1 per preceding
 * block to account for each \n terminator node in the RGA.
 */
function slatePointToRGAOffset(
  children: Descendant[],
  path: number[],
  offset: number
): number {
  const blockIdx = path[0];
  let pos = 0;

  for (let bi = 0; bi < blockIdx; bi++) {
    const block = children[bi] as { children: { text: string }[] };
    pos += block.children.reduce((s, l) => s + l.text.length, 0);
    pos += 1; // \n terminator node for this block
  }

  const curBlock = children[blockIdx] as { children: { text: string }[] } | undefined;
  if (curBlock) {
    const leafIdx = path[1] ?? 0;
    for (let li = 0; li < leafIdx; li++) {
      pos += curBlock.children[li]?.text.length ?? 0;
    }
    pos += offset;
  }

  return pos;
}

// ---- Text diff → CRDT ops -------------------------------------------

/**
 * Transform oldText → newText using the minimal set of CRDT ops.
 * Uses prefix/suffix matching. Applies ops to rga as it goes.
 * `pendingAttrs`: inline attrs to attach to newly inserted characters.
 */
function computeDiffOps(
  rga: RGA,
  oldText: string,
  newText: string,
  site: string,
  clockRef: { value: number },
  pendingAttrs: Attrs | null
): Op[] {
  let prefixLen = 0;
  while (
    prefixLen < oldText.length &&
    prefixLen < newText.length &&
    oldText[prefixLen] === newText[prefixLen]
  ) prefixLen++;

  let suffixLen = 0;
  while (
    suffixLen < oldText.length - prefixLen &&
    suffixLen < newText.length - prefixLen &&
    oldText[oldText.length - 1 - suffixLen] === newText[newText.length - 1 - suffixLen]
  ) suffixLen++;

  const deleteCount = oldText.length - prefixLen - suffixLen;
  const insertText  = newText.slice(prefixLen, suffixLen > 0 ? newText.length - suffixLen : undefined);

  const ops: Op[] = [];

  if (deleteCount > 0) {
    const delOps = opsForDelete(rga, prefixLen, deleteCount);
    for (const op of delOps) rga.apply(op);
    ops.push(...delOps);
  }

  if (insertText.length > 0) {
    const attrsToApply = pendingAttrs && hasAttrs(pendingAttrs) ? pendingAttrs : undefined;
    const insOps = opsForInsert(rga, insertText, prefixLen, site, clockRef, attrsToApply);
    for (const op of insOps) rga.apply(op);
    ops.push(...insOps);
  }

  return ops;
}

function hasAttrs(a: Attrs): boolean {
  return !!(a.bold || a.italic || a.code);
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
  const editor       = useMemo(() => withHistory(withReact(createEditor())), []);
  const rgaRef       = useRef(new RGA());
  const clientRef    = useRef<CollabClient | null>(null);
  const clockRef     = useRef({ value: 0 });
  const siteRef      = useRef("");
  const nameRef      = useRef(userName ?? "Anonymous");
  const suppressDiff = useRef(false);
  const lastTextRef  = useRef("");

  /**
   * Pending inline marks set by a collapsed-cursor toggleMark.
   * These are applied to the next batch of inserted characters via
   * computeDiffOps → opsForInsert, then cleared.
   * This is the fix for "italic/bold typed after hotkey doesn't sync".
   */
  const pendingMarksRef = useRef<Attrs | null>(null);

  const [connected,    setConnected]    = useState(false);
  const [presence,     setPresence]     = useState<CursorInfo[]>([]);
  const [offlineCount, setOfflineCount] = useState(0);
  const [siteId,       setSiteId]       = useState("");

  // Keep a stable initial value for <Slate>
  const initialValue = useMemo<Descendant[]>(
    () => [{ type: "paragraph", children: [{ text: "" }] }],
    []
  );

  // ---- Rebuild Slate from RGA ----------------------------------------

  const rebuildFromRGA = useCallback(() => {
    const newValue = rgaToSlate(rgaRef.current);
    suppressDiff.current = true;
    editor.children = newValue;
    editor.onChange();
    lastTextRef.current = rgaRef.current.text();
    Promise.resolve().then(() => { suppressDiff.current = false; });
  }, [editor]);

  // ---- WebSocket setup -----------------------------------------------

  useEffect(() => {
    const client = new CollabClient(wsUrl);
    clientRef.current = client;

    const removeHandler = client.onMessage((envelope) => {
      if (envelope.type === "welcome") {
        const p = envelope.payload as WelcomePayload;
        client.siteId  = p.siteId;
        client.color   = p.color;
        siteRef.current = p.siteId;
        setSiteId(p.siteId);
        setConnected(true);

        // Apply snapshot to a fresh RGA so reconnects start clean
        const rga = rgaRef.current;
        if (p.snapshot?.length) {
          rga.merge(p.snapshot);
        }

        // Advance clock past anything in the snapshot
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

        // Debug: show \n nodes and their attrs
        const nls = rga.visibleNodes().filter(n => n.char === "\n");
        console.log("[recv] \\n nodes after merge:", JSON.stringify(nls.map(n => ({id: n.id, attrs: n.attrs}))));
        console.log("[recv] ops received:", JSON.stringify(p.ops.filter((o: Op) => o.type === "format")));

        rebuildFromRGA();
      }

      if (envelope.type === "presence") {
        const p = envelope.payload as PresencePayload;
        setPresence(p.cursors.filter((c) => c.siteId !== siteRef.current));
      }
    });

    window.addEventListener("online",  () => { setConnected(true);  setOfflineCount(0); });
    window.addEventListener("offline", () => { setConnected(false); });

    client.connect(nameRef.current);

    return () => {
      removeHandler();
      client.disconnect();
    };
  }, [wsUrl, rebuildFromRGA]);

  // ---- Handle editor changes -----------------------------------------

  const handleChange = useCallback(
    (newValue: Descendant[]) => {
      if (suppressDiff.current) return;
      if (!siteRef.current) return;

      const rga    = rgaRef.current;
      const client = clientRef.current;

      const newText = slateToPlainText(newValue);
      const oldText = lastTextRef.current;

      if (newText !== oldText) {
        // Determine inline attrs for newly inserted characters.
        // Priority: pendingMarksRef (explicit toggle) → editor.marks (Slate carry-over).
        // editor.marks also covers the "continue bold on new line" case.
        const slateMarks = Editor.marks(editor) as Attrs | null;
        const attrsForInsert: Attrs | null =
          pendingMarksRef.current ??
          (slateMarks && hasAttrs(slateMarks) ? slateMarks : null);

        const ops = computeDiffOps(
          rga, oldText, newText, siteRef.current, clockRef.current,
          attrsForInsert
        );

        // Clear pending marks — consumed
        pendingMarksRef.current = null;

        if (ops.length > 0) {
          lastTextRef.current = rga.text();
          // After \n inserts, inherit block type to keep list/heading on split
          const inheritOps = opsForNlInheritance(rga, ops, siteRef.current, clockRef.current);
          const allOps = [...ops, ...inheritOps];
          client?.sendOps(allOps);
          setOfflineCount(client?.queueLength ?? 0);
          // Rebuild if block types changed so Slate shows correct block elements
          if (inheritOps.length > 0) {
            rebuildFromRGA();
            return;
          }
        }
      }

      // Send cursor position
      const { selection } = editor;
      if (selection && client?.connected) {
        try {
          const startPt   = Range.start(selection);
          const endPt     = Range.end(selection);
          const anchorOff = slatePointToRGAOffset(newValue, startPt.path, startPt.offset);
          const focusOff  = slatePointToRGAOffset(newValue, endPt.path,   endPt.offset);
          client.sendCursor(anchorOff, focusOff, nameRef.current);
        } catch {
          // Selection may be invalid during rebuild — ignore
        }
      }
    },
    [editor, rebuildFromRGA]
  );

  // ---- Inline formatting (bold / italic / code) ----------------------

  const isMarkActive = useCallback(
    (format: keyof Attrs): boolean => {
      const marks = Editor.marks(editor);
      return marks ? !!(marks as Record<string, unknown>)[format] : false;
    },
    [editor]
  );

  const toggleMark = useCallback(
    (format: keyof Attrs) => {
      const isActive = isMarkActive(format);
      const { selection } = editor;

      // ── Collapsed cursor (no selection) ──────────────────────────────
      // Slate toggles the pending mark in editor.marks. We track it in
      // pendingMarksRef so computeDiffOps can attach it to the next typed
      // character's insert op. Without this, the formatting never reaches
      // the RGA and doesn't sync to remote peers.
      if (!selection || Range.isCollapsed(selection)) {
        if (isActive) {
          Editor.removeMark(editor, format);
          // Remove this format from pending marks
          if (pendingMarksRef.current) {
            const updated = { ...pendingMarksRef.current };
            delete updated[format];
            pendingMarksRef.current = hasAttrs(updated) ? updated : null;
          }
        } else {
          Editor.addMark(editor, format, true);
          // Add this format to pending marks
          pendingMarksRef.current = { ...(pendingMarksRef.current ?? {}), [format]: true };
        }
        return;
      }

      // ── Range selection ──────────────────────────────────────────────
      // Generate format ops for the selected visible-node range.
      const startPt = Range.start(selection);
      const endPt   = Range.end(selection);
      const start   = slatePointToRGAOffset(editor.children, startPt.path, startPt.offset);
      const end     = slatePointToRGAOffset(editor.children, endPt.path,   endPt.offset);
      const len     = end - start;

      if (len <= 0) return;

      const attrs: Attrs = { [format]: !isActive };
      const ops = opsForFormat(rgaRef.current, start, len, attrs, siteRef.current, clockRef.current);

      for (const op of ops) rgaRef.current.apply(op);
      rebuildFromRGA();

      clientRef.current?.sendOps(ops);
      setOfflineCount(clientRef.current?.queueLength ?? 0);
    },
    [editor, isMarkActive, rebuildFromRGA]
  );

  // Convenience ref so handleKeyDown can call toggleMark without stale closure
  const toggleMarkRef = useRef(toggleMark);
  useEffect(() => { toggleMarkRef.current = toggleMark; }, [toggleMark]);

  // ---- Block formatting ----------------------------------------------

  const setBlockType = useCallback(
    (type: string) => {
      const { selection } = editor;
      if (!selection) return;

      // Use RGA offset of cursor start to identify the exact \n terminator.
      // blockIdx (Slate path[0]) is unreliable after concurrent edits because
      // the same Slate block index maps to different \n nodes on different replicas.
      const startPt = Range.start(selection);
      const cursorRGAOffset = slatePointToRGAOffset(editor.children, startPt.path, startPt.offset);

      const ops = opsForBlockFormat(
        rgaRef.current, cursorRGAOffset, type, siteRef.current, clockRef.current
      );
      console.log("[send block]", type, "cursorRGAOffset:", cursorRGAOffset, "ops:", JSON.stringify(ops));
      if (ops.length === 0) return;

      for (const op of ops) rgaRef.current.apply(op);
      rebuildFromRGA();

      clientRef.current?.sendOps(ops);
      setOfflineCount(clientRef.current?.queueLength ?? 0);
    },
    [editor, rebuildFromRGA]
  );

  // ---- Keyboard handler ----------------------------------------------

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent) => {
      for (const [hotkey, format] of Object.entries(HOTKEYS)) {
        if (isHotkey(hotkey, event)) {
          event.preventDefault();
          toggleMarkRef.current(format);
          return;
        }
      }
    },
    []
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
      if (leaf.bold)   el = <strong>{el}</strong>;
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
          return <h1 className="text-3xl font-bold my-3" {...attributes}>{children}</h1>;
        case "heading-2":
          return <h2 className="text-2xl font-semibold my-2" {...attributes}>{children}</h2>;
        case "list-item":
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
          return <p className="my-1 leading-relaxed" {...attributes}>{children}</p>;
      }
    },
    []
  );

  // ---- Render --------------------------------------------------------

  return (
    <div className="flex flex-col h-full bg-white dark:bg-zinc-900">
      {/* Status bar */}
      <div className="flex items-center gap-3 px-4 py-2 bg-zinc-50 dark:bg-zinc-800 border-b border-zinc-200 dark:border-zinc-700 text-sm">
        <span className={`inline-flex items-center gap-1.5 font-medium ${connected ? "text-green-600" : "text-red-500"}`}>
          <span className={`w-2 h-2 rounded-full ${connected ? "bg-green-500 animate-pulse" : "bg-red-500"}`} />
          {connected ? "Live" : "Offline"}
        </span>
        {offlineCount > 0 && (
          <span className="text-amber-600 dark:text-amber-400">
            {offlineCount} op{offlineCount > 1 ? "s" : ""} queued
          </span>
        )}
        {siteId && (
          <span className="text-zinc-400 text-xs ml-auto font-mono">{siteId.slice(-8)}</span>
        )}
      </div>

      <PresenceBar presence={presence} />

      <Toolbar
        editor={editor}
        onToggleMark={toggleMark}
        onSetBlock={setBlockType}
        isMarkActive={isMarkActive}
      />

      <div className="flex-1 overflow-auto px-8 py-6 max-w-4xl mx-auto w-full">
        <Slate editor={editor} initialValue={initialValue} onChange={handleChange}>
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
