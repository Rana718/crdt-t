package main

import (
	"encoding/json"
	"log"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

type Cursor struct {
	SiteID string `json:"siteId"`
	Name   string `json:"name"`
	Color  string `json:"color"`
	Anchor int    `json:"anchor"`
	Focus  int    `json:"focus"`
}

type MessageType string

const (
	MsgOp       MessageType = "op"
	MsgSync     MessageType = "sync"
	MsgCursor   MessageType = "cursor"
	MsgPresence MessageType = "presence"
	MsgWelcome  MessageType = "welcome"
)

type Message struct {
	Type    MessageType     `json:"type"`
	Payload json.RawMessage `json:"payload"`
}

type WelcomePayload struct {
	SiteID   string            `json:"siteId"`
	Color    string            `json:"color"`
	Snapshot []json.RawMessage `json:"snapshot"`
}

type OpPayload struct {
	SiteID string            `json:"siteId"`
	Ops    []json.RawMessage `json:"ops"`
}

type CursorPayload struct {
	Cursor Cursor `json:"cursor"`
}

type PresencePayload struct {
	Cursors []Cursor `json:"cursors"`
}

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

type inboundMsg struct {
	client *Client
	data   []byte
}

type Hub struct {
	mu         sync.RWMutex
	clients    map[*Client]struct{}
	register   chan *Client
	unregister chan *Client
	inbound    chan inboundMsg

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

			welcome := WelcomePayload{
				SiteID:   c.siteID,
				Color:    c.color,
				Snapshot: snap,
			}
			h.sendTo(c, MsgWelcome, welcome)

			c.cursor.Name = c.name
			c.cursor.Color = c.color
			c.cursor.SiteID = c.siteID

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
		h.mu.Lock()
		for _, rawOp := range payload.Ops {
			cp := make(json.RawMessage, len(rawOp))
			copy(cp, rawOp)
			h.opLog = append(h.opLog, cp)
		}
		h.mu.Unlock()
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
