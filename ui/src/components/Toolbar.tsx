"use client";

import React from "react";
import type { Editor } from "slate";
import type { Attrs } from "@/crdt/rga";
import {
   Bold,
   Italic,
   Code,
   Heading1,
   Heading2,
   Pilcrow,
   List,
} from "lucide-react";

interface Props {
   editor: Editor;
   onToggleMark: (format: keyof Attrs) => void;
   onSetBlock: (type: string) => void;
   isMarkActive: (format: keyof Attrs) => boolean;
}

export function Toolbar({
   editor,
   onToggleMark,
   onSetBlock,
   isMarkActive,
}: Props) {
   const btn = (
      icon: React.ReactNode,
      onClick: () => void,
      active?: boolean,
      title?: string,
   ) => (
      <button
         type="button"
         title={title}
         onMouseDown={(e) => {
            e.preventDefault();
            onClick();
         }}
         className={`p-2 rounded-md transition-colors select-none
        ${
           active
              ? "bg-zinc-800 text-white dark:bg-zinc-100 dark:text-zinc-900"
              : "text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-700"
        }`}
      >
         {icon}
      </button>
   );

   return (
      <div className="flex items-center gap-1 px-4 py-1.5 border-b border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 flex-wrap">
         {btn(
            <Bold size={18} />,
            () => onToggleMark("bold"),
            isMarkActive("bold"),
            "Bold (⌘B)",
         )}
         {btn(
            <Italic size={18} />,
            () => onToggleMark("italic"),
            isMarkActive("italic"),
            "Italic (⌘I)",
         )}
         {btn(
            <Code size={18} />,
            () => onToggleMark("code"),
            isMarkActive("code"),
            "Inline code (⌘`)",
         )}

         <div className="w-px h-5 bg-zinc-200 dark:bg-zinc-700 mx-1" />

         {btn(
            <Heading1 size={18} />,
            () => onSetBlock("heading-1"),
            false,
            "Heading 1",
         )}
         {btn(
            <Heading2 size={18} />,
            () => onSetBlock("heading-2"),
            false,
            "Heading 2",
         )}
         {btn(
            <Pilcrow size={18} />,
            () => onSetBlock("paragraph"),
            false,
            "Paragraph",
         )}
         {btn(
            <List size={18} />,
            () => onSetBlock("list-item"),
            false,
            "Bullet list",
         )}
      </div>
   );
}
