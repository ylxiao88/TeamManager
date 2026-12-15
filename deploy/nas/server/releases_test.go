package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestResidentPublication(t *testing.T) {
	s := testService(t)
	d := newSyncDevice(t, "publisher", 1)
	c, err := newCatalog(s.updates, d.ID)
	if err != nil {
		t.Fatal(err)
	}
	s.catalog = c
	srv := httptest.NewTLSServer(s)
	defer srv.Close()
	get := func(url, want string) {
		req, _ := http.NewRequest("GET", srv.URL+"/updates/"+url, nil)
		req.SetBasicAuth("reader", "fixture-reader")
		resp, e := srv.Client().Do(req)
		if e != nil {
			t.Fatal(e)
		}
		defer resp.Body.Close()
		b, e := io.ReadAll(resp.Body)
		if e != nil || resp.StatusCode != 200 || resp.Header.Get("X-TM-Version") != want || !bytes.HasSuffix(b, []byte(want)) {
			t.Fatal("incorrect hot update", url, resp.StatusCode, want)
		}
	}
	create := func(v, ch string) string {
		dir := t.TempDir()
		if e := os.Mkdir(filepath.Join(dir, "linux-x86_64"), 0700); e != nil {
			t.Fatal(e)
		}
		for _, p := range []string{"windows-x86_64", "linux-x86_64"} {
			file := "release.tmupdate"
			domain := "teammanager/nsis-release/1"
			if p == "linux-x86_64" {
				file = p + "/" + file
				domain = "teammanager/deb-release/1"
			}
			if ch == "beta" {
				domain += "/beta"
			}
			data := []byte(p + "-" + v)
			sum := fmt.Sprintf("%x", sha256.Sum256(data))
			sig := d.sign([]byte(fmt.Sprintf("%s\n%s\n%s\n%d\n%s", domain, v, p, len(data), sum)))
			hdr, _ := json.Marshal(map[string]any{"version": v, "platform": p, "digest": sum, "size": len(data), "signature": sig})
			raw := binary.BigEndian.AppendUint32(nil, uint32(len(hdr)))
			raw = append(raw, hdr...)
			raw = append(raw, data...)
			if err := os.WriteFile(filepath.Join(dir, file), raw, 0600); err != nil {
				t.Fatal(err)
			}
		}
		return dir
	}
	pub := func(v, ch, src string) error {
		args := []string{"--publisher", d.ID, "--root", s.updates, "--version", v, "--channel", ch}
		if src == "" {
			args = append(args, "--rollback")
		} else {
			args = append(args, "--source", src)
		}
		return publishRelease(args)
	}
	for _, v := range []string{"1.0.0", "1.0.1"} {
		if err := pub(v, "stable", create(v, "stable")); err != nil {
			t.Fatal(err)
		}
		get("release.tmupdate", v)
		get("linux-x86_64/release.tmupdate", v)
	}
	if err := pub("1.0.0", "stable", create("1.0.0", "stable")); err == nil {
		t.Fatal("non-rollback downgrade was accepted")
	}
	b := create("1.0.2", "beta")
	if pub("1.0.2", "stable", b) == nil {
		t.Fatal("cross-channel publish")
	}
	if err := pub("1.0.2", "beta", b); err != nil {
		t.Fatal(err)
	}
	get("beta/release.tmupdate", "1.0.2")
	get("beta/linux-x86_64/release.tmupdate", "1.0.2")
	t.Setenv("TM_DEVICE_AUTH", "1")
	live, devices, _ := syncTestEnvironment(t)
	live.catalog = c
	syncTestExchange(t, live, devices[0], syncTestRoster(t, devices, 1, ""), 200)
	live.workspace.peerFile = filepath.Join(t.TempDir(), "peers.json")
	member := devices[1]
	roster, _ := json.Marshal([]map[string]string{{"device_id": devices[0].ID}, {"device_id": member.ID}})
	if err := os.WriteFile(live.workspace.peerFile, roster, 0600); err != nil {
		t.Fatal(err)
	}
	for _, file := range []string{"release.tmupdate", "linux-x86_64/release.tmupdate"} {
		path := "/updates/beta/" + file
		if route(live, "GET", "/updates/"+file, member.Account, "sync-"+member.Account, nil, nil).Code != 200 {
			t.Fatal("legacy stable download failed")
		}
		if route(live, "GET", path, member.Account, "sync-"+member.Account, nil, nil).Code != 401 {
			t.Fatal("unsigned beta accepted")
		}
		nonce := route(live, "GET", "/device-challenge", "", "", nil, nil).Header().Get("X-TM-Challenge")
		message := fmt.Sprintf("tm-nas-request-v1\n%s\n%s\n%s\nGET\n%s\n%x", syncTestGroup, member.ID, nonce, path, sha256.Sum256(nil))
		h := map[string]string{"X-TM-Device": member.ID, "X-TM-Challenge": nonce, "X-TM-Signature": fmt.Sprintf("%x", ed25519.Sign(member.Private, []byte(message)))}
		if r := route(live, "GET", path, "", "", nil, h); r.Code != 200 || r.Header().Get("X-TM-Version") != "1.0.2" {
			t.Fatal("signed beta denied", r.Code)
		}
	}
	bad := create("1.0.3", "stable")
	if err := os.WriteFile(filepath.Join(bad, "linux-x86_64/release.tmupdate"), []byte("x"), 0600); err != nil {
		t.Fatal(err)
	}
	if pub("1.0.3", "stable", bad) == nil {
		t.Fatal("corrupt Linux accepted")
	}
	get("release.tmupdate", "1.0.1")
	if err := pub("1.0.0", "stable", ""); err != nil {
		t.Fatal(err)
	}
	get("release.tmupdate", "1.0.0")
	get("linux-x86_64/release.tmupdate", "1.0.0")
	if err := os.WriteFile(filepath.Join(s.updates, "stable.json"), []byte("{"), 0600); err != nil {
		t.Fatal(err)
	}
	get("release.tmupdate", "1.0.0")
}
func TestLiveDeviceMembership(t *testing.T) {
	t.Setenv("TM_DEVICE_AUTH", "1")
	s, d, _ := syncTestEnvironment(t)
	syncTestExchange(t, s, d[0], syncTestRoster(t, d, 1, ""), 200)
	s.workspace.peerFile = filepath.Join(t.TempDir(), "peers.json")
	change := func(ids ...string) {
		peers := []map[string]string{}
		for _, id := range ids {
			peers = append(peers, map[string]string{"device_id": id})
		}
		b, _ := json.Marshal(peers)
		if err := os.WriteFile(s.workspace.peerFile, b, 0600); err != nil {
			t.Fatal(err)
		}
	}
	post := func(want int) {
		path := "/sync/" + syncTestGroup
		body := []byte(syncTestJSON(t, workspaceRequest{Device: d[1].ID}))
		rec := httptest.NewRecorder()
		s.ServeHTTP(rec, httptest.NewRequest("GET", "/device-challenge", nil))
		nonce := rec.Header().Get("X-TM-Challenge")
		req := httptest.NewRequest("POST", path, bytes.NewReader(body))
		msg := fmt.Sprintf("tm-nas-request-v1\n%s\n%s\n%s\nPOST\n%s\n%x", syncTestGroup, d[1].ID, nonce, path, sha256.Sum256(body))
		req.Header.Set("X-TM-Device", d[1].ID)
		req.Header.Set("X-TM-Body", fmt.Sprintf("%x", sha256.Sum256(body)))
		req.Header.Set("X-TM-Challenge", nonce)
		req.Header.Set("X-TM-Signature", fmt.Sprintf("%x", ed25519.Sign(d[1].Private, []byte(msg))))
		w := httptest.NewRecorder()
		s.ServeHTTP(w, req)
		if w.Code != want {
			t.Fatal(w.Code, want)
		}
	}
	delete(s.workspace.accounts, d[1].Account)
	change(d[0].ID)
	post(401)
	change(d[0].ID, d[1].ID)
	post(200)
	change(d[0].ID)
	post(401)
	change(d[1].ID)
	post(503)
	for _, addr := range []string{"[::ffff:192.168.0.1]:18765", "[2001:db8::1%2]:18765"} {
		b, _ := json.Marshal([]map[string]any{{"device_id": d[0].ID, "addresses": []string{addr}}})
		if err := os.WriteFile(s.workspace.peerFile, b, 0600); err != nil {
			t.Fatal(err)
		}
		post(503)
	}
}
