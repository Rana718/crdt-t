import type { Descendant, Text, Element } from "slate";
import { RGA, ZERO_ID, type Op, type NodeID, type Attrs } from "./rga";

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
      if (currentAttrs.bold) leaf.bold = true;
      if (currentAttrs.italic) leaf.italic = true;
      if (currentAttrs.code) leaf.code = true;
      currentChildren.push(leaf as Text);
      currentChars = [];
   };

   const flushBlock = (blockType: string) => {
      flushRun();
      if (currentChildren.length === 0) currentChildren = [{ text: "" }];
      paragraphs.push({
         type: blockType,
         children: currentChildren,
      } as Element);
      currentChildren = [];
      currentAttrs = {};
   };

   for (const node of visible) {
      if (node.char === "\n") {
         const bt = (node.attrs as Record<string, unknown>)?.blockType as
            string | undefined;
         flushBlock(bt ?? "paragraph");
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

   flushBlock("paragraph");

   return paragraphs.length > 0
      ? paragraphs
      : [{ type: "paragraph", children: [{ text: "" }] } as Element];
}

export function opsForInsert(
   rga: RGA,
   text: string,
   atVisiblePos: number,
   site: string,
   clockRef: { value: number },
   inlineAttrs?: Attrs,
): Op[] {
   const ops: Op[] = [];
   let leftId: NodeID = rga.leftIdOf(atVisiblePos);

   for (const char of text) {
      const id: NodeID = { site, clock: ++clockRef.value };
      ops.push({ type: "insert", id, leftId, char });
      if (char !== "\n" && inlineAttrs && hasInlineAttrs(inlineAttrs)) {
         ops.push({
            type: "format",
            id,
            attrs: pickInlineAttrs(inlineAttrs),
            authClock: id.clock,
            authSite: site,
         });
      }
      leftId = id;
   }
   return ops;
}

export function opsForDelete(rga: RGA, startPos: number, length: number): Op[] {
   const ops: Op[] = [];
   const visible = rga.visibleNodes();
   for (let i = startPos; i < startPos + length && i < visible.length; i++) {
      ops.push({ type: "delete", id: visible[i].id });
   }
   return ops;
}

export function opsForFormat(
   rga: RGA,
   startPos: number,
   length: number,
   attrs: Attrs,
   site: string,
   clockRef: { value: number },
): Op[] {
   const ops: Op[] = [];
   const visible = rga.visibleNodes();
   for (let i = startPos; i < startPos + length && i < visible.length; i++) {
      const node = visible[i];
      if (node.char === "\n") continue;

      const existing = node.attrs ?? {};
      const merged: Attrs = {
         bold: attrs.bold !== undefined ? attrs.bold : existing.bold,
         italic: attrs.italic !== undefined ? attrs.italic : existing.italic,
         code: attrs.code !== undefined ? attrs.code : existing.code,
      };
      if (!merged.bold) delete merged.bold;
      if (!merged.italic) delete merged.italic;
      if (!merged.code) delete merged.code;

      ops.push({
         type: "format",
         id: node.id,
         attrs: merged,
         authClock: ++clockRef.value,
         authSite: site,
      });
   }
   return ops;
}

export function opsForBlockFormat(
   rga: RGA,
   cursorRGAOffset: number,
   blockType: string,
   site: string,
   clockRef: { value: number },
): Op[] {
   const visible = rga.visibleNodes();

   let nlNode: (typeof visible)[number] | null = null;
   for (let i = cursorRGAOffset; i < visible.length; i++) {
      if (visible[i].char === "\n") {
         nlNode = visible[i];
         break;
      }
   }

   const attrs: Attrs = {};
   if (blockType !== "paragraph")
      (attrs as Record<string, unknown>).blockType = blockType;

   if (nlNode) {
      return [
         {
            type: "format",
            id: nlNode.id,
            attrs,
            authClock: ++clockRef.value,
            authSite: site,
         },
      ];
   }

   if (blockType === "paragraph") return [];

   const lastNode = visible.length > 0 ? visible[visible.length - 1] : null;
   if (lastNode?.char === "\n") {
      return [
         {
            type: "format",
            id: lastNode.id,
            attrs,
            authClock: ++clockRef.value,
            authSite: site,
         },
      ];
   }

   const leftId: NodeID = lastNode ? lastNode.id : ZERO_ID;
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

export function opsForNlInheritance(
   rga: RGA,
   insertedOps: Op[],
   site: string,
   clockRef: { value: number },
): Op[] {
   const inherited: Op[] = [];

   for (const op of insertedOps) {
      if (op.type !== "insert" || op.char !== "\n") continue;

      const visible = rga.visibleNodes();
      const newNlIdx = visible.findIndex(
         (n) => n.id.site === op.id.site && n.id.clock === op.id.clock,
      );
      if (newNlIdx < 0) continue;

      let nextNlIdx = -1;
      for (let i = newNlIdx + 1; i < visible.length; i++) {
         if (visible[i].char === "\n") {
            nextNlIdx = i;
            break;
         }
      }
      if (nextNlIdx >= 0) {
         const nextNl = visible[nextNlIdx];
         const bt = (nextNl.attrs as Record<string, unknown>)?.blockType as
            string | undefined;
         if (bt) {
            const fmtNew: Op = {
               type: "format",
               id: op.id,
               attrs: { blockType: bt } as Attrs,
               authClock: ++clockRef.value,
               authSite: site,
            };
            rga.apply(fmtNew);
            inherited.push(fmtNew);

            if (bt === "heading-1" || bt === "heading-2") {
               const fmtOld: Op = {
                  type: "format",
                  id: nextNl.id,
                  attrs: {} as Attrs,
                  authClock: ++clockRef.value,
                  authSite: site,
               };
               rga.apply(fmtOld);
               inherited.push(fmtOld);
            }
            continue;
         }
      }

      let prevNlIdx = -1;
      for (let i = newNlIdx - 1; i >= 0; i--) {
         if (visible[i].char === "\n") {
            prevNlIdx = i;
            break;
         }
      }
      if (prevNlIdx >= 0) {
         const prevNl = visible[prevNlIdx];
         const bt = (prevNl.attrs as Record<string, unknown>)?.blockType as
            string | undefined;
         if (bt === "list-item") {
            const hasContent = visible
               .slice(prevNlIdx + 1, newNlIdx)
               .some((n) => n.char !== "\n");
            if (hasContent) {
               const fmtNew: Op = {
                  type: "format",
                  id: op.id,
                  attrs: { blockType: "list-item" } as Attrs,
                  authClock: ++clockRef.value,
                  authSite: site,
               };
               rga.apply(fmtNew);
               inherited.push(fmtNew);
            }
         }
      }
   }

   return inherited;
}

export function hasInlineAttrs(a: Attrs): boolean {
   return !!(a.bold || a.italic || a.code);
}

function pickInlineAttrs(a: Attrs): Attrs {
   const r: Attrs = {};
   if (a.bold) r.bold = true;
   if (a.italic) r.italic = true;
   if (a.code) r.code = true;
   return r;
}
