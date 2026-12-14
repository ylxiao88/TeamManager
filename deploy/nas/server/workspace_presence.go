package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"io"
	"math"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"time"
)

var workspacePresencePath = regexp.MustCompile(`^/presence/([0-9a-f-]{36})$`)
var presenceChildID = regexp.MustCompile(`^[a-zA-Z0-9_:-]{1,80}$`)

const presenceTTL = 15 * time.Second

type presenceCell struct {
	Table  string `json:"table"`
	Record string `json:"record"`
	Field  string `json:"field"`
	Child  string `json:"child,omitempty"`
}

type presenceLease struct {
	cell     *presenceCell
	sequence uint64
	expires  time.Time
}

type presenceEntry struct {
	Device      string       `json:"device"`
	Cell        presenceCell `json:"cell"`
	RemainingMS int64        `json:"remainingMs"`
}

func validPresenceCell(cell presenceCell) bool {
	if !canonicalUUID.MatchString(cell.Record) || (cell.Child != "" && !presenceChildID.MatchString(cell.Child)) {
		return false
	}
	fields := map[string][]string{
		"tasks":               {"title", "description", "executionNote", "ownerId", "collaboratorIds", "dates", "parentTaskId", "riskLevel", "progress"},
		"marketOpportunities": {"customer", "requirement", "ownerIds", "status", "counterpart", "importance"},
		"people":              {"name", "role", "department", "active"},
		"projects":            {"name", "code", "status", "ownerId", "dates", "budget", "priority", "description", "progress"},
		"procurements":        {"title", "status", "ownerId", "amount", "dueDate", "supplier", "description"},
		"dispatches":          {"goal", "ownerIds", "dueDate", "execution"},
	}
	custom, ok := strings.CutPrefix(cell.Field, "custom:")
	customField := cell.Table != "dispatches" && ok && canonicalUUID.MatchString(custom)
	if cell.Child != "" {
		return cell.Table == "procurements" &&
			(customField || slices.Contains([]string{"name", "status", "ownerId", "dueDate", "note"}, cell.Field))
	}
	allowed := fields[cell.Table]
	if allowed == nil {
		return false
	}
	return slices.Contains(allowed, cell.Field) || customField
}

func (s *workspaceSync) exchangePresence(w http.ResponseWriter, r *http.Request, group string) {
	device := r.Header.Get("X-TM-Device")
	if s.deviceAuth == nil || s.deviceAccount(device) == "" || !canonicalUUID.MatchString(group) {
		http.Error(w, "Presence authentication required", http.StatusUnauthorized)
		return
	}
	controller := http.NewResponseController(w)
	if controller.SetReadDeadline(time.Now().Add(5*time.Second)) == nil {
		defer controller.SetReadDeadline(time.Time{})
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 2048))
	if err != nil {
		http.Error(w, "Malformed presence exchange", http.StatusBadRequest)
		return
	}
	digest := sha256.Sum256(body)
	if !s.verifyRequest(r, group, digest) {
		http.Error(w, "Presence authentication failed", http.StatusUnauthorized)
		return
	}
	var request struct {
		Device   string          `json:"device"`
		Cell     json.RawMessage `json:"cell"`
		Sequence uint64          `json:"sequence"`
	}
	if !readPresenceJSON(body, &request) || request.Device != device ||
		(request.Cell != nil && (request.Sequence == 0 || request.Sequence > math.MaxInt64)) {
		http.Error(w, "Malformed presence exchange", http.StatusBadRequest)
		return
	}
	var cell *presenceCell
	if request.Cell != nil && (!readPresenceJSON(request.Cell, &cell) ||
		(cell != nil && !validPresenceCell(*cell))) {
		http.Error(w, "Invalid presence cell", http.StatusBadRequest)
		return
	}
	now := time.Now()
	s.mutex.Lock()
	state := s.state
	roster, err := readWorkspaceRoster(s.admin, group, state.Roster, state.RosterSignature)
	if err != nil || !roster.active(device) || roster.Expires <= now.UnixMilli() {
		s.mutex.Unlock()
		http.Error(w, "Device does not have current workspace membership", http.StatusForbidden)
		return
	}
	if s.presence == nil {
		s.presence = make(map[string]presenceLease)
	}
	for id, lease := range s.presence {
		if !roster.active(id) || !lease.expires.Add(time.Minute).After(now) {
			delete(s.presence, id)
		}
	}
	if request.Cell != nil && request.Sequence > s.presence[device].sequence {
		s.presence[device] = presenceLease{cell: cell, sequence: request.Sequence, expires: now.Add(presenceTTL)}
	}
	entries := make([]presenceEntry, 0, len(s.presence))
	for id, lease := range s.presence {
		if remaining := lease.expires.Sub(now).Milliseconds(); id != device && lease.cell != nil && remaining > 0 {
			entries = append(entries, presenceEntry{Device: id, Cell: *lease.cell, RemainingMS: remaining})
		}
	}
	s.mutex.Unlock()
	slices.SortFunc(entries, func(a, b presenceEntry) int { return strings.Compare(a.Device, b.Device) })
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string][]presenceEntry{"editing": entries})
}

func readPresenceJSON(data []byte, target any) bool {
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	return decoder.Decode(target) == nil && decoder.Decode(new(json.RawMessage)) == io.EOF
}
