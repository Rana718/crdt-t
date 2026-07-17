import type { Op, NodeID } from "./rga";

export type MessageType = "op" | "sync" | "cursor" | "presence" | "welcome";

export interface Envelope {
   type: MessageType;
   payload: unknown;
}

export interface WelcomePayload {
   siteId: string;
   color: string;
   snapshot: Op[];
}

export interface OpPayload {
   siteId: string;
   ops: Op[];
}

export interface CursorInfo {
   siteId: string;
   name: string;
   color: string;
   anchor: number;
   focus: number;
}

export interface PresencePayload {
   cursors: CursorInfo[];
}

export type MessageHandler = (envelope: Envelope) => void;

export class CollabClient {
   private ws: WebSocket | null = null;
   private url: string;
   private handlers: MessageHandler[] = [];
   private offlineQueue: Op[] = [];
   private reconnectDelay = 1000;
   private maxReconnectDelay = 30000;
   private destroyed = false;

   siteId = "";
   color = "";

   clock = 0;

   get connected(): boolean {
      return this.ws?.readyState === WebSocket.OPEN;
   }

   get queueLength(): number {
      return this.offlineQueue.length;
   }

   constructor(url: string) {
      this.url = url;
   }

   connect(name?: string): void {
      if (this.destroyed) return;
      const url = name
         ? `${this.url}?name=${encodeURIComponent(name)}`
         : this.url;
      const ws = new WebSocket(url);
      this.ws = ws;

      ws.onopen = () => {
         this.reconnectDelay = 1000;
         console.log("[collab] connected");
         this.flushQueue();
      };

      ws.onmessage = (event: MessageEvent) => {
         try {
            const envelope = JSON.parse(event.data as string) as Envelope;
            for (const h of this.handlers) h(envelope);
         } catch (e) {
            console.error("[collab] parse error", e);
         }
      };

      ws.onclose = () => {
         if (this.destroyed) return;
         console.log(
            `[collab] disconnected, reconnecting in ${this.reconnectDelay}ms`,
         );
         setTimeout(() => this.connect(name), this.reconnectDelay);
         this.reconnectDelay = Math.min(
            this.reconnectDelay * 2,
            this.maxReconnectDelay,
         );
      };

      ws.onerror = (e) => {
         const msg =
            (e as CloseEvent).reason ||
            (e as ErrorEvent).message ||
            "connection failed";
         console.error("[collab] ws error:", msg, e);
      };
   }

   disconnect(): void {
      this.destroyed = true;
      if (this.ws) {
         this.ws.onopen = null;
         this.ws.onclose = null;
         this.ws.onerror = null;
         this.ws.onmessage = null;
         this.ws.close();
         this.ws = null;
      }
   }

   sendOps(ops: Op[]): void {
      if (!ops.length) return;

      if (!this.connected) {
         this.offlineQueue.push(...ops);
         return;
      }

      this.send({
         type: "op",
         payload: { siteId: this.siteId, ops },
      });
   }

   sendCursor(anchor: number, focus: number, name: string): void {
      if (!this.connected) return;
      this.send({
         type: "cursor",
         payload: {
            cursor: {
               siteId: this.siteId,
               name,
               color: this.color,
               anchor,
               focus,
            },
         },
      });
   }

   onMessage(handler: MessageHandler): () => void {
      this.handlers.push(handler);
      return () => {
         this.handlers = this.handlers.filter((h) => h !== handler);
      };
   }

   drainQueue(): Op[] {
      const q = this.offlineQueue;
      this.offlineQueue = [];
      return q;
   }

   private flushQueue(): void {
      if (!this.offlineQueue.length) return;
      const q = this.drainQueue();
      console.log(`[collab] flushing ${q.length} queued ops`);
      this.sendOps(q);
   }

   tick(): number {
      return ++this.clock;
   }

   private send(envelope: Envelope): void {
      if (!this.connected) return;
      try {
         this.ws!.send(JSON.stringify(envelope));
      } catch (e) {
         console.error("[collab] send error", e);
      }
   }
}
