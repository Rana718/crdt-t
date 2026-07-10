# Collaborative Real-Time Editor with CRDT Sync

A web-based collaborative rich-text editor where multiple users edit the same document simultaneously with no data loss, built with a custom RGA CRDT implementation.

**Stack:** Go (WebSocket server) · Next.js 16 + Slate.js (editor UI) · Custom RGA CRDT (TypeScript + Go)

---

## Quick Start

### Development (two terminals)

```bash
# Terminal 1 — backend
cd backned
go mod download
go run .

# Terminal 2 — frontend
cd ui
bun install   # or: npm install
bun dev       # or: npm run dev
```

Open `http://localhost:3000` in two browser tabs. Enter different names and start typing.

### Docker

```bash
docker compose up --build
```

---

## CRDT Algorithm: Replicated Growable Array (RGA)

### Why RGA

I chose RGA over simpler approaches (OT, Logoot) because:

- **No server coordination required.** OT requires a server to serialize and transform operations into a canonical order. RGA is purely peer-to-peer; the server only *relays* operations.
- **Tombstones make IDs permanent.** Deleted nodes stay in the sequence with a deleted flag. This means any operation that references a node ID remains valid even after that node is deleted — critical for the "insert into deleted region" scenario.
- **Total order is intrinsic.** Every node has a globally unique ID `(site, clock)`. The total order rule (higher clock wins; ties broken by site descending) is the same on every replica, so concurrent inserts at the same position deterministically produce the same sequence everywhere.

### Data Structure

```
Document = doubly-linked list of Nodes
Node = { id: (site: string, clock: uint64), char: string, deleted: bool }
```

A sentinel root node with `ID = (""  , 0)` anchors the list. Every insert specifies a `leftId` — the ID of the node immediately to its left.

### Insert Algorithm

```
applyInsert(op):
  leftPos = position of op.leftId in the list
  insertAt = leftPos + 1
  while insertAt < len(nodes):
    candidate = nodes[insertAt]
    if candidate.ID < op.ID:   // new node has higher priority
      break
    insertAt++
  splice(nodes, insertAt, newNode)
```

"Higher priority" means: if two nodes both claim the same `leftId`, the one with the higher `(clock, site)` sorts closer to that left neighbour. This is the RGA ordering rule. It's deterministic and identical on every replica.

### Why This Is Commutative

Consider replicas A and B that both insert after node X concurrently:

- A inserts `(A, 10)` after X  
- B inserts `(B, 10)` after X  

On A: `[(A,10), (B,10)]` — A already placed, B scans right, `(A,10) < (B,10)` (B > A lexicographically at same clock), so B stops immediately and inserts before (A,10): result `[(B,10), (A,10)]`.

On B: `[(B,10), (A,10)]` — B already placed, A scans right, finds `(B,10) > (A,10)`, skips it, then inserts: `[(B,10), (A,10)]`.

Both replicas produce the same order ✓

### Delete Algorithm

Deletions are tombstones: `node.deleted = true`. The node stays in the list. Future inserts that reference its ID still work. Concurrent deletes of the same node are idempotent.

### Formatting (LWW)

Formatting attributes (bold, italic, code, heading, list) are overlaid per-node with Last-Writer-Wins. The "writer" is identified by `(authClock, authSite)`. Two concurrent format ops on the same node resolve by taking whichever has the higher `(clock, site)` — deterministic, no crash, no data loss.

### Merge Function

```
merge(ops):
  inserts = ops.filter(insert).sortBy(clock asc)  // causal order
  others  = ops.filter(not insert)
  for op in inserts: apply(op)
  for op in others:  apply(op)
```

Sorting inserts by clock ensures a node is always present before any delete or format targeting it. This respects causality without requiring a vector clock.

**Commutativity:** `merge(A, B) == merge(B, A)` because the total order of node IDs is deterministic — the final list position of any node is independent of the order we applied the ops.

**Associativity:** `merge(merge(A,B), C) == merge(A, merge(B,C))` because each `apply` call is idempotent (duplicate inserts are no-ops, duplicate deletes are no-ops) and the sort order is stable.

**Idempotency:** Applying the same op twice produces no change (insert checks if ID already exists; delete checks tombstone; format checks LWW clock).

---

## Concurrent Edit Scenarios (Test Cases)

All 12 scenarios are in `backned/crdt/rga_test.go`. Run with:

```bash
cd backned && go test ./crdt/... -v
```

| # | Scenario | What it proves |
|---|----------|----------------|
| 1 | Concurrent inserts at document start | Ordering rule produces identical sequence on both replicas |
| 2 | Concurrent inserts in the middle | Same, mid-document |
| 3 | Concurrent deletes of different nodes | Both deletions survive |
| 4 | Concurrent deletes of the same node | Idempotency — node deleted exactly once |
| 5 | Insert into concurrently deleted region | Tombstone preserves ID; insert survives |
| 6 | Three-way concurrent inserts | Three-way convergence |
| 7 | Offline editing and reconnect | Queued ops merge correctly after reconnect |
| 8 | Concurrent format on same node | LWW resolves consistently; no crash |
| 9 | Long concurrent sequences (4+4 chars) | Interleaved inserts converge |
| 10 | Delete-then-insert vs insert-then-delete order | Commutativity of op ordering |
| 11 | Merge idempotency | Applying same ops twice = applying once |
| 12 | Merge associativity | `(A∪B)∪C == A∪(B∪C)` |

---

## Real-Time Sync Architecture

```
Client A                    Go Server                  Client B
   │                           │                           │
   │── Op (insert 'x') ───────►│                           │
   │                           │── Op (insert 'x') ───────►│
   │                           │                           │ apply to RGA
   │◄─────────────── Op (insert 'y') ──────────────────────│
   │ apply to RGA              │                           │
```

- The server **does not hold or validate document state**. It only appends ops to an in-memory log (for new-client sync) and broadcasts to other clients.
- Each client's RGA is the source of truth for that client.
- New clients receive the full op log on connect and replay it to reconstruct current state.
- Ops are relayed within one WebSocket round-trip, well under 500 ms on any normal network.

---

## Offline / Reconnect Flow

1. When a client goes offline (network drop or `window offline` event), the WebSocket client detects the close and starts reconnection back-off.
2. Any ops generated while offline are pushed into an `offlineQueue` (in-memory array).
3. On reconnect, the server sends a fresh `welcome` message with the full op log.
4. The client applies the snapshot to a fresh RGA, then flushes the offline queue on top of it.
5. Because the RGA merge is commutative, the offline ops and the server's concurrent ops produce the same final state regardless of order.

To demo: open two tabs → tab 1 disconnects (DevTools → Network → Offline) → both tabs type → tab 1 reconnects → both changes survive.

---

## Rich Text Support

| Format | Hotkey | Implementation |
|--------|--------|----------------|
| Bold | ⌘/Ctrl+B | Slate mark + RGA format op |
| Italic | ⌘/Ctrl+I | Slate mark + RGA format op |
| Inline code | ⌘/Ctrl+` | Slate mark + RGA format op |
| H1 | Toolbar | Slate block + `\n` node attrs |
| H2 | Toolbar | Slate block + `\n` node attrs |
| Bullet list | Toolbar | Slate block + `\n` node attrs |

Two users applying conflicting formats to the same range are resolved by LWW on `(clock, site)` — no crash, both changes visible (last one wins per-character).

---

## Presence

Each client broadcasts cursor position (anchor offset in visible character sequence) on every selection change. The server relays it to all other clients as a `presence` message. Remote cursors are rendered as coloured vertical bars with name labels using DOM Range positioning.

---

## Project Structure

```
backned/
  main.go          — HTTP server, WebSocket upgrade, CORS
  hub.go           — Client registry, op relay, presence broadcast
  crdt/
    rga.go         — RGA implementation (Insert, Delete, Format, Merge, Snapshot)
    rga_test.go    — 12 concurrent scenario tests

ui/src/
  crdt/
    rga.ts         — TypeScript RGA mirror (identical algorithm)
    client.ts      — WebSocket client, offline queue, reconnection
    slate-bridge.ts — RGA ↔ Slate value conversion
  components/
    EditorPage.tsx  — Username form + page shell
    CollabEditor.tsx — Main editor: Slate + CRDT + WebSocket glue
    Toolbar.tsx     — Formatting toolbar
    PresenceBar.tsx — Connected users display
    CursorOverlay.tsx — Remote cursor caret rendering
```

---

## Whiteboard Prep

**Q: Prove merge is commutative.**  
Every op is identified by a globally unique `(site, clock)` ID. The list position of a node after merge depends only on the total order of IDs and the `leftId` pointers — not on the order ops arrive. Two replicas that have seen the same set of ops will produce the same list regardless of arrival order.

**Q: Prove merge is associative.**  
`merge` is a fold over a set of ops using `apply`. Each `apply` is idempotent and the final state depends only on the *set* of ops, not the order (given causal sort of inserts). Therefore `merge(merge(A,B), C)` and `merge(A, merge(B,C))` operate on the same set and produce the same result.

**Q: What happens when user A inserts into text user B has deleted?**  
B's delete tombstones the node but keeps it in the list. A's insert uses the tombstoned node's ID as `leftId`. The insert goes in the correct position (right after the tombstone). The tombstoned character is invisible, but A's character is visible. No data loss, no crash.
