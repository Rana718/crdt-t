// Package crdt implements a Replicated Growable Array (RGA) CRDT for
// collaborative rich-text editing.
//
// # Algorithm
//
// Every character (or formatting marker) is assigned a globally-unique ID:
//
//	ID = (SiteID string, Clock uint64)
//
// The total order of IDs is: higher Clock wins; ties broken by lexicographic
// SiteID descending.  This order is deterministic and identical on every
// replica, so concurrent inserts at the same logical position always resolve
// to the same sequence — commutativity and associativity are preserved by
// construction.
//
// Insertions supply a "left neighbour" ID. The new node is placed immediately
// after that neighbour, subject to the tie-breaking rule above.
//
// Deletions are tombstoned: the node is marked deleted but kept in the
// sequence so that IDs remain stable for future operations that were causal
// ancestors of the delete.
//
// Formatting (bold, italic, …) is stored as a separate attribute overlay
// keyed by node ID.  Two concurrent format changes on the same node are
// merged by last-writer-wins on (Clock, SiteID) — no crash, no data loss.
package crdt

import (
	"fmt"
	"sort"
	"strings"
	"sync"
)

// ---- ID ---------------------------------------------------------------

// ID uniquely identifies a node in the RGA.
type ID struct {
	Site  string `json:"site"`
	Clock uint64 `json:"clock"`
}

// Zero is the sentinel "beginning of document" ID.
var Zero = ID{}

// Less returns true when a should be ordered before b in the total order.
// Higher clock = earlier in the ordering (comes later in the list), ties
// broken by site descending so the result is deterministic.
func (a ID) Less(b ID) bool {
	if a.Clock != b.Clock {
		return a.Clock < b.Clock
	}
	return a.Site < b.Site
}

func (a ID) Equal(b ID) bool { return a.Site == b.Site && a.Clock == b.Clock }

func (a ID) String() string { return fmt.Sprintf("%s@%d", a.Site, a.Clock) }

// ---- Node -------------------------------------------------------------

// Node is one element in the RGA linked list.
type Node struct {
	ID      ID     `json:"id"`
	Char    string `json:"char"`    // single rune or special marker
	Deleted bool   `json:"deleted"` // tombstone
	LeftID  ID     `json:"leftId"`  // the authored left predecessor (for snapshot)
}

// ---- Attributes -------------------------------------------------------

// Attrs holds formatting attributes for a range of text.
type Attrs struct {
	Bold      bool   `json:"bold,omitempty"`
	Italic    bool   `json:"italic,omitempty"`
	Code      bool   `json:"code,omitempty"`
	Heading   int    `json:"heading,omitempty"`
	List      bool   `json:"list,omitempty"`
	BlockType string `json:"blockType,omitempty"`
}

// AttrOp is an attribute change stamped with the author's (Clock, Site).
type AttrOp struct {
	Clock uint64 `json:"clock"`
	Site  string `json:"site"`
	Attrs Attrs  `json:"attrs"`
}

// ---- Operations -------------------------------------------------------

// OpType enumerates operation kinds.
type OpType string

const (
	OpInsert  OpType = "insert"
	OpDelete  OpType = "delete"
	OpFormat  OpType = "format"
)

// Op is a single CRDT operation. It is the unit exchanged over WebSocket.
type Op struct {
	Type     OpType `json:"type"`
	ID       ID     `json:"id"`       // ID of the new/target node
	LeftID   ID     `json:"leftId"`   // for insert: predecessor node
	Char     string `json:"char"`     // for insert
	Attrs    Attrs  `json:"attrs"`    // for format
	AuthClock uint64 `json:"authClock"` // for format LWW
	AuthSite  string `json:"authSite"`  // for format LWW
}

// ---- RGA --------------------------------------------------------------

// RGA is a thread-safe Replicated Growable Array.
type RGA struct {
	mu      sync.RWMutex
	nodes   []*Node          // ordered sequence (includes tombstones)
	index   map[ID]*Node     // fast lookup by ID
	format  map[ID]*AttrOp   // latest formatting per node
}

// New creates an empty RGA with the sentinel root node.
func New() *RGA {
	root := &Node{ID: Zero, Char: "", Deleted: true, LeftID: Zero}
	r := &RGA{
		nodes:  []*Node{root},
		index:  map[ID]*Node{Zero: root},
		format: make(map[ID]*AttrOp),
	}
	return r
}

// ---- Apply ------------------------------------------------------------

// Apply integrates a remote (or local) operation into the RGA.
// It is idempotent: applying the same Op twice has no effect.
func (r *RGA) Apply(op Op) error {
	r.mu.Lock()
	defer r.mu.Unlock()

	switch op.Type {
	case OpInsert:
		return r.applyInsert(op)
	case OpDelete:
		return r.applyDelete(op)
	case OpFormat:
		return r.applyFormat(op)
	default:
		return fmt.Errorf("unknown op type: %s", op.Type)
	}
}

func (r *RGA) applyInsert(op Op) error {
	if _, exists := r.index[op.ID]; exists {
		return nil // idempotent
	}

	newNode := &Node{ID: op.ID, Char: op.Char, LeftID: op.LeftID}

	// Find left neighbour position
	leftPos := r.posOf(op.LeftID)
	if leftPos < 0 {
		return fmt.Errorf("left node %v not found", op.LeftID)
	}

	// RGA ordering rule (with proper descendant skipping):
	// Scan right from leftPos+1. For nodes sharing our leftId:
	//   - If candidate has higher priority (candidate >= op), skip it AND all its descendants.
	//   - If candidate has lower priority (candidate < op), stop — we insert here.
	// For nodes NOT sharing our leftId, they are descendants of a node we already
	// scanned past. We skip them if they belong to a higher-priority sibling's subtree.
	//
	// Implementation: we track depth. When we skip a same-leftId node, all subsequent
	// nodes with different leftId are its descendants until we find another same-leftId node.
	insertAt := leftPos + 1
	for insertAt < len(r.nodes) {
		candidate := r.nodes[insertAt]
		if candidate.LeftID.Equal(op.LeftID) {
			// Same parent — direct sibling comparison
			if candidate.ID.Less(op.ID) {
				// Our node has higher priority — insert here
				break
			}
			// candidate has higher or equal priority — skip it and its descendants
			insertAt++
			// Skip all descendants of this candidate (nodes whose leftId != op.LeftID)
			for insertAt < len(r.nodes) && !r.nodes[insertAt].LeftID.Equal(op.LeftID) {
				insertAt++
			}
		} else {
			// This shouldn't happen if we properly skip descendants above.
			// But if it does (e.g., we're at the boundary), stop.
			break
		}
	}

	// Insert into slice
	r.nodes = append(r.nodes, nil)
	copy(r.nodes[insertAt+1:], r.nodes[insertAt:])
	r.nodes[insertAt] = newNode
	r.index[op.ID] = newNode
	return nil
}

func (r *RGA) applyDelete(op Op) error {
	node, ok := r.index[op.ID]
	if !ok {
		// Haven't seen the insert yet; in production we'd buffer this.
		// For the assignment we trust causal delivery via the server log.
		return fmt.Errorf("delete target %v not found", op.ID)
	}
	node.Deleted = true
	return nil
}

func (r *RGA) applyFormat(op Op) error {
	node, ok := r.index[op.ID]
	if !ok {
		return fmt.Errorf("format target %v not found", op.ID)
	}
	if node.Deleted {
		return nil // formatting a tombstone is a no-op
	}

	prev, hasPrev := r.format[op.ID]
	// LWW: keep whichever format op has the higher (Clock, Site)
	if hasPrev {
		prevID := ID{Site: prev.Site, Clock: prev.Clock}
		newID := ID{Site: op.AuthSite, Clock: op.AuthClock}
		if prevID.Less(newID) {
			// new op wins
		} else {
			return nil // old op still wins — discard
		}
	}

	r.format[op.ID] = &AttrOp{
		Clock: op.AuthClock,
		Site:  op.AuthSite,
		Attrs: op.Attrs,
	}
	return nil
}

// ---- Merge ------------------------------------------------------------

// Merge integrates a complete foreign state (slice of ops) into this RGA.
// Merge is commutative and associative: Merge(A,B) == Merge(B,A) and
// Merge(Merge(A,B),C) == Merge(A,Merge(B,C)).
func (r *RGA) Merge(ops []Op) error {
	// Sort inserts by clock ascending so causal order is respected.
	inserts := make([]Op, 0, len(ops))
	others := make([]Op, 0)
	for _, op := range ops {
		if op.Type == OpInsert {
			inserts = append(inserts, op)
		} else {
			others = append(others, op)
		}
	}
	sort.Slice(inserts, func(i, j int) bool {
		return inserts[i].ID.Clock < inserts[j].ID.Clock
	})
	for _, op := range inserts {
		if err := r.Apply(op); err != nil {
			return err
		}
	}
	for _, op := range others {
		if err := r.Apply(op); err != nil {
			return err
		}
	}
	return nil
}

// ---- Snapshot ---------------------------------------------------------

// Snapshot returns all ops needed to reconstruct current state.
func (r *RGA) Snapshot() []Op {
	r.mu.RLock()
	defer r.mu.RUnlock()

	ops := make([]Op, 0, len(r.nodes)+len(r.format))

	// Skip sentinel at index 0
	for i := 1; i < len(r.nodes); i++ {
		n := r.nodes[i]
		ops = append(ops, Op{
			Type:   OpInsert,
			ID:     n.ID,
			LeftID: n.LeftID, // use authored left, not positional predecessor
			Char:   n.Char,
		})
		if n.Deleted {
			ops = append(ops, Op{
				Type: OpDelete,
				ID:   n.ID,
			})
		}
	}

	for id, attr := range r.format {
		ops = append(ops, Op{
			Type:      OpFormat,
			ID:        id,
			Attrs:     attr.Attrs,
			AuthClock: attr.Clock,
			AuthSite:  attr.Site,
		})
	}
	return ops
}

// ---- Text -------------------------------------------------------------

// Text returns the visible (non-tombstoned) text of the document.
func (r *RGA) Text() string {
	r.mu.RLock()
	defer r.mu.RUnlock()

	var sb strings.Builder
	for _, n := range r.nodes {
		if !n.Deleted && n.Char != "" {
			sb.WriteString(n.Char)
		}
	}
	return sb.String()
}

// ---- Helpers ----------------------------------------------------------

func (r *RGA) posOf(id ID) int {
	for i, n := range r.nodes {
		if n.ID.Equal(id) {
			return i
		}
	}
	return -1
}
