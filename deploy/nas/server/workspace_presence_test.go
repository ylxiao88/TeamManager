package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestWorkspacePresenceLeaseAndPermissions(t *testing.T) {
	t.Setenv("TM_DEVICE_AUTH", "1")
	s, devices, _ := syncTestEnvironment(t)
	admin, sender, reader := devices[0], devices[1], devices[2]
	syncTestExchange(t, s, admin, syncTestRoster(t, devices, 1, ""), http.StatusOK)
	path := "/presence/" + syncTestGroup
	exchange := func(device syncTestDevice, body map[string]any, status int) []presenceEntry {
		t.Helper()
		body["device"] = device.ID
		raw := []byte(syncTestJSON(t, body))
		challenge := httptest.NewRecorder()
		s.ServeHTTP(challenge, httptest.NewRequest(http.MethodGet, "/device-challenge", nil))
		nonce := challenge.Header().Get("X-TM-Challenge")
		message := fmt.Sprintf("tm-nas-request-v1\n%s\n%s\n%s\nPOST\n%s\n%x", syncTestGroup, device.ID, nonce, path, sha256.Sum256(raw))
		r := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(raw))
		r.Header.Set("X-TM-Device", device.ID)
		r.Header.Set("X-TM-Challenge", nonce)
		r.Header.Set("X-TM-Signature", fmt.Sprintf("%x", ed25519.Sign(device.Private, []byte(message))))
		w := httptest.NewRecorder()
		s.ServeHTTP(w, r)
		if w.Code != status {
			t.Fatalf("presence HTTP %d, want %d: %s", w.Code, status, w.Body.String())
		}
		var reply struct {
			Editing []presenceEntry `json:"editing"`
		}
		if status == http.StatusOK {
			if err := json.Unmarshal(w.Body.Bytes(), &reply); err != nil {
				t.Fatal(err)
			}
		}
		return reply.Editing
	}
	cell := presenceCell{Table: "tasks", Record: syncTestEditID, Field: "executionNote"}
	exchange(sender, map[string]any{"cell": cell, "sequence": 1}, http.StatusOK)
	entries := exchange(reader, map[string]any{}, http.StatusOK)
	if len(entries) != 1 || entries[0].Device != sender.ID || entries[0].Cell != cell ||
		entries[0].RemainingMS <= 0 || entries[0].RemainingMS > presenceTTL.Milliseconds() {
		t.Fatal("presence heartbeat did not produce a scoped lease")
	}
	exchange(sender, map[string]any{"cell": nil, "sequence": 2}, http.StatusOK)
	exchange(sender, map[string]any{"cell": cell, "sequence": 1}, http.StatusOK)
	if len(exchange(reader, map[string]any{}, http.StatusOK)) != 0 {
		t.Fatal("a late heartbeat restored the released lease")
	}
	exchange(sender, map[string]any{"cell": presenceCell{Table: "people", Record: syncTestEditID, Field: "accountEmail"}, "sequence": 3}, http.StatusBadRequest)
	exchange(sender, map[string]any{"cell": cell, "sequence": 3, "draft": "private"}, http.StatusBadRequest)
	exchange(sender, map[string]any{"cell": cell, "sequence": 3}, http.StatusOK)
	lease := s.workspace.presence[sender.ID]
	lease.expires = time.Now().Add(-time.Second)
	s.workspace.presence[sender.ID] = lease
	if len(exchange(reader, map[string]any{}, http.StatusOK)) != 0 {
		t.Fatal("expired presence leaked into current leases")
	}
	syncTestExchange(t, s, admin, syncTestRoster(t, devices, 2, sender.ID), http.StatusOK)
	exchange(sender, map[string]any{"cell": cell, "sequence": 4}, http.StatusForbidden)
}
