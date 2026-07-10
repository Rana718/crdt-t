package main

import (
	"encoding/json"
	"log"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

// ---- Presence ---------------------------------------------------------

// Cursor represents a user's current cursor/selection in the document.
type Cursor struct {
	SiteID string `json:"siteId"`
	Name   string `json:"name"`
	Color  string `json:"color"`
	// Position as index into visible character sequence
	Anchor int `json:"anchor"`
	Focus  int `json:"focus"`
}

// ---- Messages ---------------------------------------------------------

// MessageType identifies WebSocket message categories.
type MessageType string

const (
	MsgOp       MessageType = "op"       // CRDT operation(s)
	MsgSync     MessageType = "sync"     // full snapshot (sent on join)
	MsgCursor   MessageType = "cursor"   // cursor position update
	MsgPresence MessageType = "presence" // full presence list
	MsgWelcome  MessageType = "welcome"  // server→client: your siteId
)

// Message is the envelope for all WebSocket frames.
type Message struct {
	Type    MessageType     `json:"type"`
	Payload json.RawMessage `json:"payload"`
}

// WelcomePayload is sent to a new client with its assigned SiteID.
type WelcomePayload struct {
	SiteID   string            `json:"siteId"`
	Color    string            `json:"color"`
	Snapshot []json.RawMessage `json:"snapshot"` // current doc state as raw op JSON
}

// OpPayload wraps one or more ops plus the sender's site.
type OpPayload struct {
	SiteID string            `json:"siteId"`
	Ops    []json.RawMessage `json:"ops"`
}

// CursorPayload wraps a cursor update.
type CursorPayload struct {
	Cursor Cursor `json:"cursor"`
}

// PresencePayload lists all connected users' cursors.
type PresencePayload struct {
	Cursors []Cursor `json:"cursors"`
}

// ---- Client -----------------------------------------------------------

type Client struct {
	hub    *Hub
	conn   *websocket.Conn
	send   chan []byte
	siteID string
	name   string
	color  string
	cursor Cursor
}

func (c *Client) writePump() {
	ticker := time.NewTicker(30 * time.Second)
	defer func() {
		ticker.Stop()
		c.conn.Close()
	}()
	for {
		select {
		case msg, ok := <-c.send:
			c.conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
			if !ok {
				c.conn.WriteMessage(websocket.CloseMessage, []byte{})
				return
			}
			if err := c.conn.WriteMessage(websocket.TextMessage, msg); err != nil {
				return
			}
		case <-ticker.C:
			c.conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
			if err := c.conn.WriteMessage(websocket.PingMessage, nil); err != nil {
				return
			}
		}
	}
}

func (c *Client) readPump() {
	defer func() {
		c.hub.unregister <- c
		c.conn.Close()
	}()
	c.conn.SetReadLimit(512 * 1024)
	c.conn.SetReadDeadline(time.Now().Add(60 * time.Second))
	c.conn.SetPongHandler(func(string) error {
		c.conn.SetReadDeadline(time.Now().Add(60 * time.Second))
		return nil
	})
	for {
		_, raw, err := c.conn.ReadMessage()
		if err != nil {
			if websocket.IsUnexpectedCloseError(err, websocket.CloseGoingAway, websocket.CloseAbnormalClosure) {
				log.Printf("ws error: %v", err)
			}
			break
		}
		c.hub.inbound <- inboundMsg{client: c, data: raw}
	}
}

// ---- Hub --------------------------------------------------------------

type inboundMsg struct {
	client *Client
	data   []byte
}

// Hub manages connected clients and the shared operation log.
type Hub struct {
	mu         sync.RWMutex
	clients    map[*Client]struct{}
	register   chan *Client
	unregister chan *Client
	inbound    chan inboundMsg

	// Append-only log of all ops (used to bring new clients up to speed)
	opLog []json.RawMessage
}

func newHub() *Hub {
	return &Hub{
		clients:    make(map[*Client]struct{}),
		register:   make(chan *Client, 16),
		unregister: make(chan *Client, 16),
		inbound:    make(chan inboundMsg, 256),
	}
}

var colors = []string{
	"#e63946", "#2a9d8f", "#e9c46a", "#f4a261",
	"#457b9d", "#8338ec", "#06d6a0", "#ffb703",
}

var colorIdx int

func (h *Hub) nextColor() string {
	c := colors[colorIdx%len(colors)]
	colorIdx++
	return c
}

func (h *Hub) run() {
	for {
		select {
		case c := <-h.register:
			h.mu.Lock()
			h.clients[c] = struct{}{}
			// Build snapshot payload
			snap := h.opLog
			if snap == nil {
				snap = []json.RawMessage{}
			}
			h.mu.Unlock()

			// Send welcome + snapshot
			welcome := WelcomePayload{
				SiteID:   c.siteID,
				Color:    c.color,
				Snapshot: snap,
			}
			h.sendTo(c, MsgWelcome, welcome)

			// Set initial cursor name
			c.cursor.Name = c.name
			c.cursor.Color = c.color
			c.cursor.SiteID = c.siteID

			// Broadcast updated presence list
			h.broadcastPresence()

		case c := <-h.unregister:
			h.mu.Lock()
			delete(h.clients, c)
			h.mu.Unlock()
			close(c.send)
			h.broadcastPresence()

		case msg := <-h.inbound:
			h.handleInbound(msg)
		}
	}
}

func (h *Hub) handleInbound(msg inboundMsg) {
	var envelope Message
	if err := json.Unmarshal(msg.data, &envelope); err != nil {
		log.Printf("bad message from %s: %v", msg.client.siteID, err)
		return
	}

	switch envelope.Type {
	case MsgOp:
		var payload OpPayload
		if err := json.Unmarshal(envelope.Payload, &payload); err != nil {
			log.Printf("bad op payload: %v", err)
			return
		}
		// Append each raw op to the log
		h.mu.Lock()
		for _, rawOp := range payload.Ops {
			// Make a copy to avoid aliasing
			cp := make(json.RawMessage, len(rawOp))
			copy(cp, rawOp)
			h.opLog = append(h.opLog, cp)
		}
		h.mu.Unlock()
		// Relay to all other clients
		h.broadcastExcept(msg.client, MsgOp, payload)

	case MsgCursor:
		var payload CursorPayload
		if err := json.Unmarshal(envelope.Payload, &payload); err != nil {
			return
		}
		msg.client.cursor = payload.Cursor
		msg.client.cursor.SiteID = msg.client.siteID
		msg.client.cursor.Color = msg.client.color
		msg.client.cursor.Name = msg.client.name
		h.broadcastPresence()
	}
}

func (h *Hub) sendTo(c *Client, t MessageType, payload any) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return
	}
	msg, _ := json.Marshal(Message{Type: t, Payload: raw})
	select {
	case c.send <- msg:
	default:
		// slow client: drop
	}
}

func (h *Hub) broadcastExcept(skip *Client, t MessageType, payload any) {
	raw, _ := json.Marshal(payload)
	msg, _ := json.Marshal(Message{Type: t, Payload: raw})
	h.mu.RLock()
	defer h.mu.RUnlock()
	for c := range h.clients {
		if c == skip {
			continue
		}
		select {
		case c.send <- msg:
		default:
		}
	}
}

func (h *Hub) broadcastPresence() {
	h.mu.RLock()
	cursors := make([]Cursor, 0, len(h.clients))
	for c := range h.clients {
		cursors = append(cursors, c.cursor)
	}
	h.mu.RUnlock()

	raw, _ := json.Marshal(PresencePayload{Cursors: cursors})
	msg, _ := json.Marshal(Message{Type: MsgPresence, Payload: raw})
	h.mu.RLock()
	defer h.mu.RUnlock()
	for c := range h.clients {
		select {
		case c.send <- msg:
		default:
		}
	}
}
