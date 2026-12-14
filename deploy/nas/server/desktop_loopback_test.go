package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/tls"
	"encoding/json"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

// Opt-in integration of the actual desktop backend with an ephemeral TLS server.
// Keys correspond to the three throwaway identities in nas_e2e.rs.
func TestDesktopLoopback(t *testing.T) {
	binary := os.Getenv("TM_DESKTOP_TEST_BINARY")
	if binary == "" {
		t.Skip("requires the compiled tm-desktop library tests")
	}
	service := testService(t)
	var ids []string
	for _, seed := range []byte{201, 202, 203} {
		public := ed25519.NewKeyFromSeed(bytes.Repeat([]byte{seed}, 32)).Public().(ed25519.PublicKey)
		ids = append(ids, deviceEncoding.EncodeToString(public))
	}
	bindings, _ := json.Marshal(map[string][]string{"alice": ids})
	var err error
	service.workspace, err = newWorkspaceSync(service.backups, ids[0], string(bindings), service.accounts)
	if err != nil {
		t.Fatal(err)
	}
	cert, key, root, err := createCertificate([]string{"127.0.0.1"})
	if err != nil {
		t.Fatal(err)
	}
	pair, err := tls.X509KeyPair(cert, key)
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewUnstartedServer(service)
	server.TLS = &tls.Config{Certificates: []tls.Certificate{pair}}
	server.StartTLS()
	defer server.Close()
	dir := t.TempDir()
	ca, secret := filepath.Join(dir, "ca.pem"), filepath.Join(dir, "fixture.txt")
	if err = os.WriteFile(ca, root, 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(secret, []byte("fixture-alice"), 0600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(binary, "--ignored", "--exact", "workspace_sync::nas_e2e::administrator_offline_members_exchange_through_nas_and_recover_from_outage", "--nocapture")
	cmd.Env = append(os.Environ(), "TM_NAS_E2E_URL="+server.URL, "TM_NAS_E2E_CA="+ca, "TM_NAS_E2E_ACCOUNT=alice", "TM_NAS_E2E_PASSWORD_FILE="+secret, "TM_QA_ORDERED_JOURNAL=1")
	output, err := cmd.CombinedOutput()
	t.Log(string(output))
	if err != nil || !bytes.Contains(output, []byte("1 passed")) {
		t.Fatal("desktop integration failed", err)
	}
}
