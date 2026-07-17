package crdt_test

import (
	"testing"

	"collab/crdt"
)

func buildRGA(ops []crdt.Op) *crdt.RGA {
	r := crdt.New()
	for _, op := range ops {
		if err := r.Apply(op); err != nil {
			panic(err)
		}
	}
	return r
}

func seedHello() ([]crdt.Op, *crdt.RGA) {
	ops := []crdt.Op{}
	chars := []string{"h", "e", "l", "l", "o"}
	prev := crdt.Zero
	for i, ch := range chars {
		op := crdt.Op{
			Type:   crdt.OpInsert,
			ID:     crdt.ID{Site: "seed", Clock: uint64(i + 1)},
			LeftID: prev,
			Char:   ch,
		}
		ops = append(ops, op)
		prev = op.ID
	}
	r := buildRGA(ops)
	return ops, r
}


func TestScenario1_ConcurrentInsertsAtStart(t *testing.T) {
	base, _ := seedHello()

	opA := crdt.Op{Type: crdt.OpInsert, ID: crdt.ID{Site: "A", Clock: 10}, LeftID: crdt.Zero, Char: "X"}
	opB := crdt.Op{Type: crdt.OpInsert, ID: crdt.ID{Site: "B", Clock: 10}, LeftID: crdt.Zero, Char: "Y"}

	rgaA := buildRGA(base)
	rgaB := buildRGA(base)
	rgaA.Apply(opA)
	rgaB.Apply(opB)

	rgaA.Apply(opB)
	rgaB.Apply(opA)

	if rgaA.Text() != rgaB.Text() {
		t.Errorf("convergence failed: A=%q B=%q", rgaA.Text(), rgaB.Text())
	}
	want := "YXhello"
	if rgaA.Text() != want {
		t.Errorf("order wrong: got %q want %q", rgaA.Text(), want)
	}
}


func TestScenario2_ConcurrentInsertsMiddle(t *testing.T) {
	base, _ := seedHello()
	leftID := crdt.ID{Site: "seed", Clock: 3}

	opA := crdt.Op{Type: crdt.OpInsert, ID: crdt.ID{Site: "A", Clock: 20}, LeftID: leftID, Char: "A"}
	opB := crdt.Op{Type: crdt.OpInsert, ID: crdt.ID{Site: "B", Clock: 20}, LeftID: leftID, Char: "B"}

	rgaA := buildRGA(base)
	rgaB := buildRGA(base)
	rgaA.Apply(opA)
	rgaB.Apply(opB)
	rgaA.Apply(opB)
	rgaB.Apply(opA)

	if rgaA.Text() != rgaB.Text() {
		t.Errorf("convergence: A=%q B=%q", rgaA.Text(), rgaB.Text())
	}
	want := "helBAlo"
	if rgaA.Text() != want {
		t.Errorf("order: got %q want %q", rgaA.Text(), want)
	}
}


func TestScenario3_ConcurrentDeletesDifferentNodes(t *testing.T) {
	base, _ := seedHello()

	opA := crdt.Op{Type: crdt.OpDelete, ID: crdt.ID{Site: "seed", Clock: 1}} 
	opB := crdt.Op{Type: crdt.OpDelete, ID: crdt.ID{Site: "seed", Clock: 5}} 

	rgaA := buildRGA(base)
	rgaB := buildRGA(base)
	rgaA.Apply(opA)
	rgaB.Apply(opB)
	rgaA.Apply(opB)
	rgaB.Apply(opA)

	if rgaA.Text() != rgaB.Text() {
		t.Errorf("convergence: A=%q B=%q", rgaA.Text(), rgaB.Text())
	}
	if rgaA.Text() != "ell" {
		t.Errorf("got %q want \"ell\"", rgaA.Text())
	}
}


func TestScenario4_ConcurrentDeleteSameNode(t *testing.T) {
	base, _ := seedHello()

	opA := crdt.Op{Type: crdt.OpDelete, ID: crdt.ID{Site: "seed", Clock: 3}} 
	opB := crdt.Op{Type: crdt.OpDelete, ID: crdt.ID{Site: "seed", Clock: 3}}

	rgaA := buildRGA(base)
	rgaB := buildRGA(base)
	rgaA.Apply(opA)
	rgaB.Apply(opB)
	rgaA.Apply(opB)
	rgaB.Apply(opA)

	if rgaA.Text() != rgaB.Text() {
		t.Errorf("convergence: A=%q B=%q", rgaA.Text(), rgaB.Text())
	}
	if rgaA.Text() != "helo" {
		t.Errorf("got %q want \"helo\"", rgaA.Text())
	}
}


func TestScenario5_InsertIntoDeletedRegion(t *testing.T) {
	base, _ := seedHello()
	opA := crdt.Op{Type: crdt.OpDelete, ID: crdt.ID{Site: "seed", Clock: 3}}
	opB := crdt.Op{Type: crdt.OpInsert, ID: crdt.ID{Site: "B", Clock: 30}, LeftID: crdt.ID{Site: "seed", Clock: 3}, Char: "Z"}

	rgaA := buildRGA(base)
	rgaB := buildRGA(base)
	rgaA.Apply(opA)
	rgaB.Apply(opB)
	rgaA.Apply(opB)
	rgaB.Apply(opA)

	if rgaA.Text() != rgaB.Text() {
		t.Errorf("convergence: A=%q B=%q", rgaA.Text(), rgaB.Text())
	}
	if rgaA.Text() != "heZlo" {
		t.Errorf("got %q want \"heZlo\"", rgaA.Text())
	}
}


func TestScenario6_ThreeWayConcurrentInserts(t *testing.T) {
	base, _ := seedHello()
	left := crdt.Zero

	opA := crdt.Op{Type: crdt.OpInsert, ID: crdt.ID{Site: "A", Clock: 50}, LeftID: left, Char: "1"}
	opB := crdt.Op{Type: crdt.OpInsert, ID: crdt.ID{Site: "B", Clock: 50}, LeftID: left, Char: "2"}
	opC := crdt.Op{Type: crdt.OpInsert, ID: crdt.ID{Site: "C", Clock: 50}, LeftID: left, Char: "3"}

	rgaA := buildRGA(base)
	rgaB := buildRGA(base)
	rgaC := buildRGA(base)

	rgaA.Apply(opA)
	rgaB.Apply(opB)
	rgaC.Apply(opC)

	for _, r := range []*crdt.RGA{rgaA, rgaB, rgaC} {
		r.Apply(opA)
		r.Apply(opB)
		r.Apply(opC)
	}

	if rgaA.Text() != rgaB.Text() || rgaB.Text() != rgaC.Text() {
		t.Errorf("three-way divergence: A=%q B=%q C=%q", rgaA.Text(), rgaB.Text(), rgaC.Text())
	}
}


func TestScenario7_OfflineReconnectMerge(t *testing.T) {
	base, _ := seedHello()

	offlineOps := []crdt.Op{}
	prev := crdt.ID{Site: "seed", Clock: 5}
	suffix := []string{" ", "w", "o", "r", "l", "d"}
	for i, ch := range suffix {
		op := crdt.Op{
			Type:   crdt.OpInsert,
			ID:     crdt.ID{Site: "A", Clock: uint64(100 + i)},
			LeftID: prev,
			Char:   ch,
		}
		offlineOps = append(offlineOps, op)
		prev = op.ID
	}

	opB := crdt.Op{Type: crdt.OpDelete, ID: crdt.ID{Site: "seed", Clock: 1}}

	rgaA := buildRGA(base)
	rgaB := buildRGA(base)
	for _, op := range offlineOps {
		rgaA.Apply(op)
	}
	rgaB.Apply(opB)

	for _, op := range offlineOps {
		rgaB.Apply(op)
	}
	rgaA.Apply(opB)

	if rgaA.Text() != rgaB.Text() {
		t.Errorf("convergence: A=%q B=%q", rgaA.Text(), rgaB.Text())
	}
	if rgaA.Text() != "ello world" {
		t.Errorf("got %q want \"ello world\"", rgaA.Text())
	}
}


func TestScenario8_ConcurrentFormatSameNode(t *testing.T) {
	base, _ := seedHello()
	targetID := crdt.ID{Site: "seed", Clock: 1} 

	opA := crdt.Op{
		Type: crdt.OpFormat, ID: targetID,
		Attrs: crdt.Attrs{Bold: true}, AuthSite: "A", AuthClock: 200,
	}
	opB := crdt.Op{
		Type: crdt.OpFormat, ID: targetID,
		Attrs: crdt.Attrs{Italic: true}, AuthSite: "B", AuthClock: 200,
	}

	rgaA := buildRGA(base)
	rgaB := buildRGA(base)
	rgaA.Apply(opA)
	rgaB.Apply(opB)
	rgaA.Apply(opB)
	rgaB.Apply(opA)

	snA := rgaA.Snapshot()
	snB := rgaB.Snapshot()

	fmtA := findFormat(snA, targetID)
	fmtB := findFormat(snB, targetID)

	if fmtA == nil || fmtB == nil {
		t.Fatal("format op missing from snapshot")
	}
	if fmtA.AuthSite != fmtB.AuthSite || fmtA.AuthClock != fmtB.AuthClock {
		t.Errorf("format LWW diverged: A=%+v B=%+v", fmtA, fmtB)
	}
	if fmtA.AuthSite != "B" {
		t.Errorf("B should win (B>A lexicographically), got %q", fmtA.AuthSite)
	}
}

func findFormat(ops []crdt.Op, id crdt.ID) *crdt.Op {
	for i := range ops {
		if ops[i].Type == crdt.OpFormat && ops[i].ID.Equal(id) {
			return &ops[i]
		}
	}
	return nil
}


func TestScenario9_LongConcurrentSequences(t *testing.T) {
	base, _ := seedHello()

	opsA := []crdt.Op{}
	prev := crdt.ID{Site: "seed", Clock: 5}
	for i := 0; i < 4; i++ {
		op := crdt.Op{
			Type: crdt.OpInsert, ID: crdt.ID{Site: "A", Clock: uint64(300 + i)},
			LeftID: prev, Char: "A",
		}
		opsA = append(opsA, op)
		prev = op.ID
	}

	opsB := []crdt.Op{}
	prev = crdt.ID{Site: "seed", Clock: 5}
	for i := 0; i < 4; i++ {
		op := crdt.Op{
			Type: crdt.OpInsert, ID: crdt.ID{Site: "B", Clock: uint64(300 + i)},
			LeftID: prev, Char: "B",
		}
		opsB = append(opsB, op)
		prev = op.ID
	}

	rgaA := buildRGA(base)
	rgaB := buildRGA(base)
	for _, op := range opsA {
		rgaA.Apply(op)
	}
	for _, op := range opsB {
		rgaB.Apply(op)
	}
	for _, op := range opsA {
		rgaB.Apply(op)
	}
	for _, op := range opsB {
		rgaA.Apply(op)
	}

	if rgaA.Text() != rgaB.Text() {
		t.Errorf("convergence: A=%q B=%q", rgaA.Text(), rgaB.Text())
	}
	t.Logf("long sequence result: %q", rgaA.Text())
}


func TestScenario10_DeleteInsertCommutativity(t *testing.T) {
	base, _ := seedHello()
	target := crdt.ID{Site: "seed", Clock: 2} 

	delOp := crdt.Op{Type: crdt.OpDelete, ID: target}
	insOp := crdt.Op{
		Type: crdt.OpInsert, ID: crdt.ID{Site: "A", Clock: 400},
		LeftID: target, Char: "E",
	}

	rgaA := buildRGA(base)
	rgaA.Apply(delOp)
	rgaA.Apply(insOp)

	rgaB := buildRGA(base)
	rgaB.Apply(insOp)
	rgaB.Apply(delOp)

	if rgaA.Text() != rgaB.Text() {
		t.Errorf("commutativity: A=%q B=%q", rgaA.Text(), rgaB.Text())
	}
	if rgaA.Text() != "hEllo" {
		t.Errorf("got %q want \"hEllo\"", rgaA.Text())
	}
}


func TestScenario11_MergeIdempotent(t *testing.T) {
	base, _ := seedHello()
	ops := []crdt.Op{
		{Type: crdt.OpInsert, ID: crdt.ID{Site: "A", Clock: 500}, LeftID: crdt.Zero, Char: "X"},
	}
	r := buildRGA(base)
	r.Merge(ops)
	text1 := r.Text()
	r.Merge(ops) 
	text2 := r.Text()
	if text1 != text2 {
		t.Errorf("idempotency: %q != %q", text1, text2)
	}
}


func TestScenario12_MergeAssociativity(t *testing.T) {
	baseOps, _ := seedHello()

	opA := crdt.Op{Type: crdt.OpInsert, ID: crdt.ID{Site: "A", Clock: 600}, LeftID: crdt.Zero, Char: "1"}
	opB := crdt.Op{Type: crdt.OpInsert, ID: crdt.ID{Site: "B", Clock: 601}, LeftID: crdt.Zero, Char: "2"}
	opC := crdt.Op{Type: crdt.OpInsert, ID: crdt.ID{Site: "C", Clock: 602}, LeftID: crdt.Zero, Char: "3"}

	rAB := buildRGA(baseOps)
	rAB.Apply(opA)
	rAB.Apply(opB)
	rABC1 := buildRGA(rAB.Snapshot())
	rABC1.Apply(opC)

	rBC := buildRGA(baseOps)
	rBC.Apply(opB)
	rBC.Apply(opC)
	rABC2 := buildRGA(rBC.Snapshot())
	rABC2.Apply(opA)

	if rABC1.Text() != rABC2.Text() {
		t.Errorf("associativity: (A∪B)∪C=%q != A∪(B∪C)=%q", rABC1.Text(), rABC2.Text())
	}
}
