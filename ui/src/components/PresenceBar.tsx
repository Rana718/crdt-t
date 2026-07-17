"use client";

import React from "react";
import { Users } from "lucide-react";
import type { CursorInfo } from "@/crdt/client";

interface Props {
   presence: CursorInfo[];
}

export function PresenceBar({ presence }: Props) {
   if (presence.length === 0) return null;

   return (
      <div className="flex items-center gap-2 px-4 py-1.5 bg-zinc-50 dark:bg-zinc-800 border-b border-zinc-200 dark:border-zinc-700 text-xs">
         <Users size={14} className="text-zinc-400" />
         <span className="text-zinc-500 mr-1">Also here:</span>
         {presence.map((c) => (
            <span
               key={c.siteId}
               className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-white font-medium"
               style={{ backgroundColor: c.color }}
            >
               <span className="w-1.5 h-1.5 rounded-full bg-white opacity-80" />
               {c.name}
            </span>
         ))}
      </div>
   );
}
