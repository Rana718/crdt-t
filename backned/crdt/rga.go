package crdt

import (
	"fmt"
	"sort"
	"strings"
	"sync"
)

type ID struct {
	Site  string `json:"site"`
	Clock uint64 `json:"clock"`
}

var Zero = ID{}

func (a ID) Less(b ID) bool {
	if a.Clock != b.Clock {
		return a.Clock < b.Clock
	}
	return a.Site < b.Site
}

func (a ID) Equal(b ID) bool { return a.Site == b.Site && a.Clock == b.Clock }

func (a ID) String() string { return fmt.Sprintf("%s@%d", a.Site, a.Clock) }

type Node struct {
	ID      ID     `json:"id"`
	Char    string `json:"char"`
	Deleted bool   `json:"deleted"`
	LeftID  ID     `json:"leftId"`
}

type Attrs struct {
	Bold      bool   `json:"bold,omitempty"`
	Italic    bool   `json:"italic,omitempty"`
	Code      bool   `json:"code,omitempty"`
	Heading   int    `json:"heading,omitempty"`
	List      bool   `json:"list,omitempty"`
	BlockType string `json:"blockType,omitempty"`
}

type AttrOp struct {
	Clock uint64 `json:"clock"`
	Site  string `json:"site"`
	Attrs Attrs  `json:"attrs"`
}

type OpType string

const (
	OpInsert OpType = "insert"
	OpDelete OpType = "delete"
	OpFormat OpType = "format"
)

type Op struct {
	Type      OpType `json:"type"`
	ID        ID     `json:"id"`
	LeftID    ID     `json:"leftId"`
	Char      string `json:"char"`
	Attrs     Attrs  `json:"attrs"`
	AuthClock uint64 `json:"authClock"`
	AuthSite  string `json:"authSite"`
}

type RGA struct {
	mu     sync.RWMutex
	nodes  []*Node
	index  map[ID]*Node
	format map[ID]*AttrOp
}

func New() *RGA {
	root := &Node{ID: Zero, Char: "", Deleted: true, LeftID: Zero}
	r := &RGA{
		nodes:  []*Node{root},
		index:  map[ID]*Node{Zero: root},
		format: make(map[ID]*AttrOp),
	}
	return r
}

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

	leftPos := r.posOf(op.LeftID)
	if leftPos < 0 {
		return fmt.Errorf("left node %v not found", op.LeftID)
	}

	insertAt := leftPos + 1
	for insertAt < len(r.nodes) {
		candidate := r.nodes[insertAt]
		if candidate.LeftID.Equal(op.LeftID) {
			if candidate.ID.Less(op.ID) {
				break
			}
			insertAt++
			for insertAt < len(r.nodes) && !r.nodes[insertAt].LeftID.Equal(op.LeftID) {
				insertAt++
			}
		} else {
			break
		}
	}

	r.nodes = append(r.nodes, nil)
	copy(r.nodes[insertAt+1:], r.nodes[insertAt:])
	r.nodes[insertAt] = newNode
	r.index[op.ID] = newNode
	return nil
}

func (r *RGA) applyDelete(op Op) error {
	node, ok := r.index[op.ID]
	if !ok {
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
		return nil
	}

	prev, hasPrev := r.format[op.ID]
	if hasPrev {
		prevID := ID{Site: prev.Site, Clock: prev.Clock}
		newID := ID{Site: op.AuthSite, Clock: op.AuthClock}
		if prevID.Less(newID) {
		} else {
			return nil
		}
	}

	r.format[op.ID] = &AttrOp{
		Clock: op.AuthClock,
		Site:  op.AuthSite,
		Attrs: op.Attrs,
	}
	return nil
}

func (r *RGA) Merge(ops []Op) error {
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

func (r *RGA) Snapshot() []Op {
	r.mu.RLock()
	defer r.mu.RUnlock()

	ops := make([]Op, 0, len(r.nodes)+len(r.format))

	for i := 1; i < len(r.nodes); i++ {
		n := r.nodes[i]
		ops = append(ops, Op{
			Type:   OpInsert,
			ID:     n.ID,
			LeftID: n.LeftID,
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

func (r *RGA) posOf(id ID) int {
	for i, n := range r.nodes {
		if n.ID.Equal(id) {
			return i
		}
	}
	return -1
}
