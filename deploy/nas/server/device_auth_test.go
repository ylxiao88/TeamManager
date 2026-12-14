package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestDeviceChallenge(t *testing.T) {
	t.Setenv("TM_DEVICE_AUTH", "1")
	s, d, _ := syncTestEnvironment(t)
	syncTestExchange(t, s, d[0], syncTestRoster(t, d, 1, ""), 200)
	path := "/sync/" + syncTestGroup
	body := []byte(syncTestJSON(t, workspaceRequest{Device: d[1].ID}))
	sign := func() http.Header {
		w := httptest.NewRecorder()
		s.ServeHTTP(w, httptest.NewRequest("GET", "/device-challenge", nil))
		nonce := w.Header().Get("X-TM-Challenge")
		msg := fmt.Sprintf("tm-nas-request-v1\n%s\n%s\n%s\nPOST\n%s\n%x", syncTestGroup, d[1].ID, nonce, path, sha256.Sum256(body))
		h := http.Header{}
		h.Set("X-TM-Device", d[1].ID)
		h.Set("X-TM-Body", fmt.Sprintf("%x", sha256.Sum256(body)))
		h.Set("X-TM-Challenge", nonce)
		h.Set("X-TM-Signature", fmt.Sprintf("%x", ed25519.Sign(d[1].Private, []byte(msg))))
		return h
	}
	check := func(h http.Header, b []byte, want int) {
		r := httptest.NewRequest("POST", path, bytes.NewReader(b))
		r.Header = h
		w := httptest.NewRecorder()
		s.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("got %d want %d", w.Code, want)
		}
	}
	h := sign()
	check(h, body, 200)
	check(h, body, 401)
	check(sign(), append(body, ' '), 401)
	h = sign()
	h.Set("X-TM-Device", d[2].ID)
	check(h, body, 401)
	syncTestExchange(t, s, d[0], syncTestRoster(t, d, 2, d[1].ID), 200)
	check(sign(), body, 403)
}
