"use client";

import React, { useState } from "react";
import { FileText, Wifi, WifiOff } from "lucide-react";
import { CollabEditor } from "./CollabEditor";

const WS_URL = process.env.NEXT_PUBLIC_WS_URL ?? "ws://localhost:8080/ws";

export function EditorPage() {
   const [name, setName] = useState("");
   const [joined, setJoined] = useState(false);

   if (!joined) {
      return (
         <div className="flex flex-1 items-center justify-center bg-zinc-50 dark:bg-zinc-900">
            <div className="bg-white dark:bg-zinc-800 rounded-2xl shadow-lg p-10 w-full max-w-sm flex flex-col gap-6">
               <div className="flex items-center gap-3">
                  <div className="p-2 bg-zinc-100 dark:bg-zinc-700 rounded-lg">
                     <FileText
                        size={24}
                        className="text-zinc-600 dark:text-zinc-300"
                     />
                  </div>
                  <div>
                     <h1 className="text-2xl font-bold text-zinc-900 dark:text-zinc-100">
                        Collab Editor
                     </h1>
                     <p className="text-sm text-zinc-500 mt-0.5">
                        Real-time collaborative editing with CRDT sync
                     </p>
                  </div>
               </div>
               <form
                  onSubmit={(e) => {
                     e.preventDefault();
                     if (name.trim()) setJoined(true);
                  }}
                  className="flex flex-col gap-3"
               >
                  <input
                     type="text"
                     placeholder="Your name"
                     value={name}
                     onChange={(e) => setName(e.target.value)}
                     className="w-full px-4 py-2.5 rounded-lg border border-zinc-300 dark:border-zinc-600 bg-white dark:bg-zinc-700 text-zinc-900 dark:text-zinc-100 outline-none focus:ring-2 focus:ring-zinc-400 text-sm"
                     autoFocus
                     maxLength={32}
                  />
                  <button
                     type="submit"
                     disabled={!name.trim()}
                     className="bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 rounded-lg py-2.5 font-medium text-sm hover:bg-zinc-700 dark:hover:bg-zinc-300 disabled:opacity-40 transition-colors"
                  >
                     Join Document
                  </button>
               </form>
               <p className="text-xs text-zinc-400 text-center">
                  Open multiple tabs to collaborate in real time
               </p>
            </div>
         </div>
      );
   }

   return (
      <div className="flex flex-col flex-1 h-screen">
         <header className="px-6 py-3 border-b border-zinc-200 dark:border-zinc-700 flex items-center gap-3 bg-white dark:bg-zinc-900">
            <FileText size={18} className="text-zinc-500" />
            <span className="font-semibold text-zinc-900 dark:text-zinc-100">
               Collab Editor
            </span>
            <span className="text-zinc-300 dark:text-zinc-600">·</span>
            <span className="text-sm text-zinc-500">Untitled Document</span>
            <span className="ml-auto text-xs text-zinc-400 font-mono bg-zinc-100 dark:bg-zinc-800 px-2 py-0.5 rounded">
               RGA CRDT
            </span>
         </header>
         <div className="flex-1 overflow-hidden">
            <CollabEditor wsUrl={WS_URL} userName={name} />
         </div>
      </div>
   );
}
