package main

import (
	"crypto/ed25519"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"net/http"
	"sync"
	"time"
)

// Challenges are valid for one request and are invalidated on restart.
type challenges struct {
	key  [32]byte
	mu   sync.Mutex
	used map[string]map[string]int64
	busy sync.Map
}

func newChallenges() *challenges {
	c := &challenges{used: make(map[string]map[string]int64)}
	if _, err := rand.Read(c.key[:]); err != nil {
		panic("NAS challenge initialization failed")
	}
	return c
}
func (c *challenges) tag(prefix []byte) []byte {
	m := hmac.New(sha256.New, c.key[:])
	m.Write(prefix)
	return m.Sum(nil)[:16]
}
func (c *challenges) issue(w http.ResponseWriter) {
	var raw [32]byte
	binary.BigEndian.PutUint64(raw[:8], uint64(time.Now().Add(time.Minute).UnixMilli()))
	if _, err := rand.Read(raw[8:16]); err != nil {
		w.WriteHeader(503)
		return
	}
	copy(raw[16:], c.tag(raw[:16]))
	w.Header().Set("X-TM-Challenge", hex.EncodeToString(raw[:]))
	w.WriteHeader(http.StatusNoContent)
}
func (c *challenges) expiry(nonce string) int64 {
	if c == nil || len(nonce) != 64 {
		return 0
	}
	raw, err := hex.DecodeString(nonce)
	if err != nil || hex.EncodeToString(raw) != nonce || !hmac.Equal(raw[16:], c.tag(raw[:16])) {
		return 0
	}
	return int64(binary.BigEndian.Uint64(raw[:8]))
}

// An unsigned challenge never consumes a replay slot.
func (c *challenges) consume(id, nonce string, expires int64) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	now := time.Now().UnixMilli()
	if expires <= now {
		return false
	}
	if c.used[id] == nil {
		c.used[id] = make(map[string]int64)
	}
	used := c.used[id]
	for k, v := range used {
		if v <= now {
			delete(used, k)
		}
	}
	if len(used) >= 256 || used[nonce] != 0 {
		return false
	}
	used[nonce] = expires
	return true
}
func (s *workspaceSync) deviceAccount(id string) string {
	if validDeviceID(id) {
		if s.peerFile != "" {
			members, err := s.readMembers()
			if err == nil && members[id] {
				return "@device"
			}
			return ""
		}
		for account, devices := range s.accounts {
			if devices[id] {
				return account
			}
		}
	}
	return ""
}
func (s *workspaceSync) verifyRequest(r *http.Request, group string, digest [32]byte) bool {
	c := s.deviceAuth
	id := r.Header.Get("X-TM-Device")
	nonce := r.Header.Get("X-TM-Challenge")
	if c == nil || len(nonce) != 64 || !validDeviceID(id) || len(r.Header.Get("X-TM-Signature")) != 128 {
		return false
	}
	expires := c.expiry(nonce)
	if expires <= time.Now().UnixMilli() {
		return false
	}
	key, _ := deviceEncoding.DecodeString(id)
	signature, err := hex.DecodeString(r.Header.Get("X-TM-Signature"))
	msg := fmt.Sprintf("tm-nas-request-v1\n%s\n%s\n%s\n%s\n%s\n%x", group, id, nonce, r.Method, r.URL.EscapedPath(), digest)
	return err == nil && ed25519.Verify(key, []byte(msg), signature) && c.consume(id, nonce, expires)
}
func (s *workspaceSync) allowUpdate(r *http.Request, id string) bool {
	s.mutex.Lock()
	defer s.mutex.Unlock()
	st := s.state
	if st.Group == "" || !s.verifyRequest(r, st.Group, sha256.Sum256(nil)) {
		return false
	}
	roster, err := readWorkspaceRoster(s.admin, st.Group, st.Roster, st.RosterSignature)
	return err == nil && roster.active(id) && roster.Expires > time.Now().UnixMilli()
}
