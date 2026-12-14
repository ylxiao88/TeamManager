package main

import (
	"bytes"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const deviceID = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"

func testService(t *testing.T) *service {
	t.Helper()
	accounts := map[string]accountCredentials{
		"alice":  {digest: sha256.Sum256([]byte("fixture-alice")), devices: map[string]bool{deviceID: true}},
		"bob":    {digest: sha256.Sum256([]byte("fixture-bob")), devices: map[string]bool{deviceID: true}},
		"reader": {digest: sha256.Sum256([]byte("fixture-reader"))},
	}
	return newService(accounts, t.TempDir(), t.TempDir(), backupLimits{
		uploadBytes: 1024, accountBytes: 1024, totalBytes: 1024, accountCount: 1, totalCount: 2,
	})
}

func route(s *service, method, path, account, password string, data []byte, headers map[string]string) *httptest.ResponseRecorder {
	request := httptest.NewRequest(method, path, bytes.NewReader(data))
	if account != "" {
		request.SetBasicAuth(account, password)
	}
	for name, value := range headers {
		request.Header.Set(name, value)
	}
	response := httptest.NewRecorder()
	s.ServeHTTP(response, request)
	return response
}

func testSnapshot(version uint32) []byte {
	page := make([]byte, 512)
	copy(page, "SQLite format 3\x00")
	binary.BigEndian.PutUint16(page[16:18], 512)
	copy(page[18:24], []byte{1, 1, 0, 64, 32, 32})
	binary.BigEndian.PutUint32(page[24:28], 1)
	binary.BigEndian.PutUint32(page[28:32], 1)
	binary.BigEndian.PutUint32(page[44:48], 4)
	binary.BigEndian.PutUint32(page[56:60], 1)
	binary.BigEndian.PutUint32(page[60:64], version)
	binary.BigEndian.PutUint32(page[92:96], 1)
	binary.BigEndian.PutUint32(page[96:100], 3040000)
	page[100] = 13 // Empty sqlite_schema table leaf.
	binary.BigEndian.PutUint16(page[105:107], 512)
	return page
}

func snapshotPath(device string, data []byte) string {
	digest := sha256.Sum256(data)
	return "/backups/" + device + "/" + hex.EncodeToString(digest[:]) + ".sqlite3"
}

func TestHTTPSCredentialBootstrap(t *testing.T) {
	root := t.TempDir()
	secrets := filepath.Join(root, "secrets")
	passwordPath := filepath.Join(root, "alice.password")
	args := []string{"--secrets", secrets, "--host", "127.0.0.1,nas.test", "--account", "alice", "--password-file", passwordPath, "--devices", deviceID}
	if err := initialize(args); err != nil {
		t.Fatal(err)
	}
	if err := initialize(args); err == nil {
		t.Fatal("initialization replaced existing secrets")
	}
	if err := createAccount(secrets, "bob", filepath.Join(secrets, "password"), "", false); err == nil {
		t.Fatal("plaintext export entered mounted secrets")
	}
	if err := createAccount(secrets, "bob", filepath.Join(root, "bob.password"), "", true); err != nil {
		t.Fatal(err)
	}
	if err := createAccount(secrets, "bob", filepath.Join(root, "other.password"), "", false); err == nil {
		t.Fatal("existing account was replaced")
	}
	if _, err := os.Stat(filepath.Join(root, "other.password")); !os.IsNotExist(err) {
		t.Fatal("duplicate account left a plaintext export")
	}
	accounts, err := loadAccounts(filepath.Join(secrets, "accounts"))
	if err != nil {
		t.Fatal(err)
	}
	passwordBytes, err := os.ReadFile(passwordPath)
	if err != nil {
		t.Fatal(err)
	}
	password := strings.TrimSpace(string(passwordBytes))
	if len(accounts) != 2 || len(password) != 43 || accounts["alice"].digest != sha256.Sum256([]byte(password)) ||
		!accounts["alice"].devices[deviceID] || len(accounts["bob"].devices) != 0 || !accounts["bob"].loopbackOnly {
		t.Fatal("provisioned account files did not match")
	}
	s := testService(t)
	s.accounts = accounts
	certFile := filepath.Join(secrets, "tls.crt")
	pair, err := tls.LoadX509KeyPair(certFile, filepath.Join(secrets, "tls.key"))
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewUnstartedServer(s)
	server.TLS = &tls.Config{MinVersion: tls.VersionTLS12, Certificates: []tls.Certificate{pair}}
	server.StartTLS()
	defer server.Close()
	if err := probe([]string{"--url", server.URL + "/healthz", "--certificate", certFile}); err != nil {
		t.Fatal(err)
	}
	ca, err := os.ReadFile(filepath.Join(secrets, "ca.crt"))
	if err != nil {
		t.Fatal(err)
	}
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM(ca) {
		t.Fatal("unusable exported CA")
	}
	transport := &http.Transport{TLSClientConfig: &tls.Config{RootCAs: pool}}
	t.Cleanup(transport.CloseIdleConnections)
	client := &http.Client{Transport: transport}
	response, err := client.Get(server.URL + "/healthz")
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	body, err := io.ReadAll(response.Body)
	if err != nil || response.StatusCode != 200 || string(body) != "ok\n" {
		t.Fatal("trusted external HTTPS health probe failed")
	}
	backup := testSnapshot(0)
	request, err := http.NewRequest(http.MethodPut, server.URL+snapshotPath(deviceID, backup), bytes.NewReader(backup))
	if err != nil {
		t.Fatal(err)
	}
	request.SetBasicAuth("alice", password)
	put, err := client.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer put.Body.Close()
	if put.StatusCode != http.StatusCreated {
		body, _ := io.ReadAll(put.Body)
		t.Fatalf("HTTPS backup status %d %s", put.StatusCode, body)
	}
	snapshot := filepath.Join(root, "test.sqlite3")
	if err := os.WriteFile(snapshot, backup, 0600); err != nil {
		t.Fatal(err)
	}
	update := filepath.Join(s.updates, "release.tmupdate")
	if err := os.WriteFile(update, []byte("signed-package transport fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := smoke([]string{"--url", server.URL, "--ca-file", filepath.Join(secrets, "ca.crt"), "--account", "alice", "--password-file", passwordPath,
		"--update-file", update, "--snapshot", snapshot, "--device", deviceID, "--backup-root", s.backups}); err != nil {
		t.Fatal(err)
	}
}

func TestVerificationAccountIsLoopbackOnly(t *testing.T) {
	s := testService(t)
	name := "verification"
	password := "isolated-test-password"
	s.accounts[name] = accountCredentials{digest: sha256.Sum256([]byte(password)), loopbackOnly: true}
	if err := os.WriteFile(filepath.Join(s.updates, "release.tmupdate"), []byte("fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	for address, want := range map[string]int{"127.0.0.1:1234": 200, "[::1]:1234": 200, "172.19.0.1:1234": 401, "192.0.2.100:1234": 401} {
		request := httptest.NewRequest(http.MethodGet, "/updates/release.tmupdate", nil)
		request.RemoteAddr = address
		request.SetBasicAuth(name, password)
		request.Header.Set("X-Forwarded-For", "127.0.0.1")
		result := httptest.NewRecorder()
		s.ServeHTTP(result, request)
		if result.Code != want {
			t.Fatalf("verification account from %s returned %d, want %d", address, result.Code, want)
		}
	}
}

func TestUpdateRawBytesAndRange(t *testing.T) {
	s := testService(t)
	bundle := []byte("raw package bytes")
	for _, path := range []string{"release.tmupdate", "linux-x86_64/release.tmupdate"} {
		local := filepath.Join(s.updates, filepath.FromSlash(path))
		if err := os.MkdirAll(filepath.Dir(local), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(local, bundle, 0600); err != nil {
			t.Fatal(err)
		}
		url := "/updates/" + path
		if result := route(s, http.MethodGet, url, "", "", nil, nil); result.Code != 401 || result.Header().Get("WWW-Authenticate") == "" {
			t.Fatalf("missing update auth gate: %d", result.Code)
		}
		if result := route(s, http.MethodGet, url, "alice", "fixture-alice", nil, nil); result.Code != 200 || !bytes.Equal(result.Body.Bytes(), bundle) {
			t.Fatalf("update not served byte-for-byte: %d %s", result.Code, result.Body)
		}
		result := route(s, http.MethodGet, url, "bob", "fixture-bob", nil, map[string]string{"Range": "bytes=4-10"})
		if result.Code != 206 || result.Body.String() != "package" || result.Header().Get("Content-Range") != "bytes 4-10/17" {
			t.Fatalf("range response %d %q %q", result.Code, result.Body, result.Header().Get("Content-Range"))
		}
	}
	if result := route(s, http.MethodGet, "/updates/%72elease.tmupdate", "alice", "fixture-alice", nil, nil); result.Code != 404 {
		t.Fatalf("noncanonical path response %d", result.Code)
	}
}

func TestBackupDeduplicationIsolationAndLimits(t *testing.T) {
	s := testService(t)
	first, other := testSnapshot(1), testSnapshot(2)
	firstPath, otherPath := snapshotPath(deviceID, first), snapshotPath(deviceID, other)
	put := func(want int, path, account, password string, body []byte) {
		t.Helper()
		response := route(s, http.MethodPut, path, account, password, body, nil)
		if response.Code != want {
			t.Fatalf("backup response %d, wanted %d: %s", response.Code, want, response.Body)
		}
	}
	put(401, firstPath, "alice", "wrong", first)
	put(403, firstPath, "reader", "fixture-reader", first)
	put(403, snapshotPath("B"+deviceID[1:], first), "alice", "fixture-alice", first)
	put(422, firstPath, "alice", "fixture-alice", other)
	put(422, snapshotPath(deviceID, make([]byte, 512)), "alice", "fixture-alice", make([]byte, 512))
	put(413, otherPath, "alice", "fixture-alice", make([]byte, 1025))
	put(201, firstPath, "alice", "fixture-alice", first)
	put(204, firstPath, "alice", "fixture-alice", first)
	put(422, firstPath, "alice", "fixture-alice", other)
	put(507, otherPath, "alice", "fixture-alice", other)
	put(201, firstPath, "bob", "fixture-bob", first)
	put(204, firstPath, "bob", "fixture-bob", first)
	put(507, otherPath, "bob", "fixture-bob", other)
	for _, account := range []string{"alice", "bob"} {
		path := filepath.Join(s.backups, account, deviceID, filepath.Base(firstPath))
		data, err := os.ReadFile(path)
		if err != nil || !bytes.Equal(data, first) {
			t.Fatalf("account storage mismatch: %v", err)
		}
		result := route(s, http.MethodGet, firstPath, account, "fixture-"+account, nil, nil)
		if result.Code != 405 || bytes.Equal(result.Body.Bytes(), first) {
			t.Fatal("snapshot bytes exposed through GET")
		}
	}
	if temporary, err := filepath.Glob(filepath.Join(s.backups, ".upload-*")); err != nil || len(temporary) != 0 {
		t.Fatalf("temporary files were left after upload: %v %v", temporary, err)
	}
}

func TestRecoveryUsesAccountAndDeviceAndServesImmutableBytes(t *testing.T) {
	s := testService(t)
	data := testSnapshot(1)
	path := snapshotPath(deviceID, data)
	list := "/recovery/" + deviceID
	file := strings.Replace(path, "/backups/", "/recovery/", 1)
	for _, test := range []struct {
		method, path, user, password string
		status                       int
	}{
		{http.MethodGet, list, "", "", 401},
		{http.MethodGet, list, "reader", "fixture-reader", 403},
		{http.MethodGet, "/recovery/B" + deviceID[1:], "alice", "fixture-alice", 403},
		{http.MethodGet, file, "alice", "fixture-alice", 404},
		{http.MethodDelete, file, "alice", "fixture-alice", 405},
		{http.MethodPut, path, "alice", "fixture-alice", 422},
	} {
		got := route(s, test.method, test.path, test.user, test.password, make([]byte, len(data)), nil)
		if got.Code != test.status {
			t.Fatalf("%s got %d, want %d", test.method, got.Code, test.status)
		}
	}
	if got := route(s, http.MethodPut, path, "alice", "fixture-alice", data, nil); got.Code != 201 {
		t.Fatalf("upload returned %d", got.Code)
	}
	got := route(s, http.MethodGet, list, "alice", "fixture-alice", nil, nil)
	var versions []backupVersion
	if err := json.Unmarshal(got.Body.Bytes(), &versions); got.Code != 200 || err != nil || len(versions) != 1 {
		t.Fatalf("backup history returned %d with %d versions, %v", got.Code, len(versions), err)
	}
	digest := strings.TrimSuffix(filepath.Base(path), ".sqlite3")
	if versions[0].SHA256 != digest || versions[0].Size != int64(len(data)) || versions[0].CreatedAt.IsZero() {
		t.Fatal("incorrect backup history")
	}
	got = route(s, http.MethodGet, file, "bob", "fixture-bob", nil, nil)
	if got.Code != 404 {
		t.Fatalf("another permitted account can access alice's backup: %d", got.Code)
	}
	got = route(s, http.MethodGet, file, "alice", "fixture-alice", nil, nil)
	if got.Code != 200 || !bytes.Equal(got.Body.Bytes(), data) {
		t.Fatalf("backup content mismatch: %d", got.Code)
	}
	got = route(s, http.MethodGet, file, "alice", "fixture-alice", nil, map[string]string{"Range": "bytes=0-15"})
	if got.Code != 206 || !bytes.Equal(got.Body.Bytes(), data[:16]) {
		t.Fatalf("range content mismatch: %d", got.Code)
	}
}
