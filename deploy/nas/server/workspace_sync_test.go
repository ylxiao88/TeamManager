package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

const syncTestGroup = "019acc00-0000-7000-8000-000000000001"
const syncTestEditID = "019acc00-1234-7000-8000-000000000001"

type syncTestDevice struct {
	ID      string
	Member  string
	Account string
	Private ed25519.PrivateKey
}

func newSyncDevice(t *testing.T, account string, index int) syncTestDevice {
	t.Helper()
	pub, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return syncTestDevice{
		ID:      deviceEncoding.EncodeToString(pub),
		Member:  fmt.Sprintf("019acc01-0000-7000-8000-%012d", index),
		Account: account,
		Private: private,
	}
}

func (a syncTestDevice) sign(message []byte) workspaceSignature {
	signature := ed25519.Sign(a.Private, message)
	out := make(workspaceSignature, len(signature))
	for i, value := range signature {
		out[i] = int(value)
	}
	return out
}

func syncTestJSON(t *testing.T, value any) string {
	t.Helper()
	var buffer bytes.Buffer
	encoder := json.NewEncoder(&buffer)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		t.Fatal(err)
	}
	return string(bytes.TrimSpace(buffer.Bytes()))
}

func syncTestEnvironment(t *testing.T) (*service, []syncTestDevice, string) {
	t.Helper()
	s := testService(t)
	admin := newSyncDevice(t, "admin", 1)
	sender := newSyncDevice(t, "sender", 2)
	reader := newSyncDevice(t, "recipient", 3)
	devices := []syncTestDevice{admin, sender, reader}
	mapping := make(map[string][]string)
	for _, device := range devices {
		s.accounts[device.Account] = accountCredentials{digest: sha256.Sum256([]byte("sync-" + device.Account))}
		mapping[device.Account] = []string{device.ID}
	}
	mappingJSON := syncTestJSON(t, mapping)
	var err error
	s.workspace, err = newWorkspaceSync(s.backups, admin.ID, mappingJSON, s.accounts)
	if err != nil {
		t.Fatal(err)
	}
	return s, devices, mappingJSON
}

func syncTestRoster(t *testing.T, devices []syncTestDevice, revision uint64, revoked string) workspaceRequest {
	t.Helper()
	roster := workspaceRoster{
		Group:    syncTestGroup,
		Name:     "隔离测试组",
		Admin:    devices[0].ID,
		Revision: revision,
		Expires:  time.Now().Add(time.Hour).UnixMilli(),
	}
	for _, device := range devices {
		roster.Members = append(roster.Members, workspaceMember{device.ID, device.Member, device.ID == revoked})
	}
	raw := syncTestJSON(t, roster)
	return workspaceRequest{
		Device: roster.Admin, Roster: raw,
		RosterSignature: devices[0].sign([]byte(rosterDomain + raw)),
	}
}

func syncTestBase(t *testing.T, admin syncTestDevice, revision, head uint64, receipts [][]string) (string, workspaceSignature) {
	t.Helper()
	raw := syncTestJSON(t, workspaceBaseline{
		Revision: revision, Head: head, Receipts: receipts, PeerOperations: true,
		Data: map[string]json.RawMessage{"title": json.RawMessage(`"任务"`)},
	})
	digest := sha256.Sum256([]byte(baselineDomain + syncTestGroup + "\x00" + raw))
	return raw, admin.sign(digest[:])
}

func syncTestOperation(author syncTestDevice, id, title string) (workspacePacket, string, string) {
	// This uses the Rust field order and includes characters encoding/json
	// normally HTML-escapes. A persisted packet must retain its signed bytes.
	raw := json.RawMessage(fmt.Sprintf(
		`{"group":"%s","author":"%s","actor":null,"id":"%s","at":"2026-12-13T10:00:00Z","action":"save_task","payload":{"title":"%s"},"changes":[]}`,
		syncTestGroup, author.ID, id, title,
	))
	signed := append([]byte(operationDomain), raw...)
	return workspacePacket{raw, author.sign(signed)}, id + ":" + author.ID, fmt.Sprintf("%x", sha256.Sum256(signed))
}

func syncTestExchange(t *testing.T, s *service, device syncTestDevice, request workspaceRequest, status int) (*httptest.ResponseRecorder, workspaceResponse) {
	t.Helper()
	request.Device = device.ID
	response := route(s, http.MethodPost, "/sync/"+syncTestGroup, device.Account, "sync-"+device.Account, []byte(syncTestJSON(t, request)), nil)
	if response.Code != status {
		t.Fatalf("HTTP %d, want %d: %s", response.Code, status, response.Body.String())
	}
	var parsed workspaceResponse
	if status == http.StatusOK {
		if err := json.NewDecoder(response.Body).Decode(&parsed); err != nil {
			t.Fatal(err)
		}
	}
	return response, parsed
}

func TestWorkspaceSyncPersistsAcrossClientsAndServiceRestart(t *testing.T) {
	s, devices, mapping := syncTestEnvironment(t)
	admin, sender, recipient := devices[0], devices[1], devices[2]
	publish := syncTestRoster(t, devices, 1, "")
	publish.Base, publish.Proof = syncTestBase(t, admin, 3, 0, nil)
	syncTestExchange(t, s, admin, publish, http.StatusOK)

	_, fetched := syncTestExchange(t, s, sender, workspaceRequest{}, http.StatusOK)
	if fetched.Base != publish.Base || fetched.Roster != publish.Roster {
		t.Fatal("member did not receive signed baseline and roster")
	}
	packet, key, digest := syncTestOperation(sender, syncTestEditID, "已修改 <任务> & 保留签名")
	push := workspaceRequest{Version: workspaceVersion{3, 0}, Operations: []workspacePacket{packet}}
	for i := 0; i < 2; i++ {
		_, ack := syncTestExchange(t, s, sender, push, http.StatusOK)
		if len(ack.Stored) != 1 || ack.Stored[0] != key || len(ack.Operations) != 0 || ack.Base != "" {
			t.Fatal("operation did not receive an idempotent durable receipt")
		}
	}
	restarted, err := newWorkspaceSync(s.backups, admin.ID, mapping, s.accounts)
	if err != nil {
		t.Fatal(err)
	}
	s.workspace = restarted
	_, delivered := syncTestExchange(t, s, recipient, workspaceRequest{}, http.StatusOK)
	if len(delivered.Operations) != 1 || !bytes.Equal(delivered.Operations[0].Operation, packet.Operation) || delivered.Base != publish.Base {
		t.Fatal("second member could not read the baseline and same operation after service restart")
	}
	if _, verifiedDigest, err := readWorkspaceOperation(syncTestGroup, delivered.Operations[0]); err != nil || verifiedDigest != digest {
		t.Fatal("service changed the signed operation bytes")
	}
	_, alreadyKnown := syncTestExchange(t, s, recipient, workspaceRequest{Known: []string{key}}, http.StatusOK)
	if len(alreadyKnown.Operations) != 0 {
		t.Fatal("known operation returned again")
	}

	nextBase, nextProof := syncTestBase(t, admin, 4, 1, [][]string{{key, digest}})
	syncTestExchange(t, s, admin, workspaceRequest{Base: nextBase, Proof: nextProof}, http.StatusOK)
	syncTestExchange(t, s, sender, push, http.StatusOK)
	_, settled := syncTestExchange(t, s, recipient, workspaceRequest{Version: workspaceVersion{3, 0}}, http.StatusOK)
	if settled.Base != nextBase || len(settled.Operations) != 0 {
		t.Fatal("finalized operation was relayed again")
	}
	fork, _, _ := syncTestOperation(sender, syncTestEditID, "冲突修改")
	syncTestExchange(t, s, sender, workspaceRequest{Operations: []workspacePacket{fork}}, http.StatusConflict)
	_, stale := syncTestExchange(t, s, sender, publish, http.StatusOK)
	if stale.Base != nextBase {
		t.Fatal("signed older baseline replaced newer state")
	}
}

func TestWorkspaceArrivalOrderSurvivesRetryAndRestart(t *testing.T) {
	s, devices, mapping := syncTestEnvironment(t)
	admin, a, b := devices[0], devices[1], devices[2]
	publish := syncTestRoster(t, devices, 1, "")
	publish.Base, publish.Proof = syncTestBase(t, admin, 3, 0, nil)
	syncTestExchange(t, s, admin, publish, http.StatusOK)
	first, k1, _ := syncTestOperation(a, "019acc00-1234-7000-8000-000000000009", "first")
	second, k2, _ := syncTestOperation(b, syncTestEditID, "second")
	syncTestExchange(t, s, a, workspaceRequest{Operations: []workspacePacket{first}}, http.StatusOK)
	syncTestExchange(t, s, b, workspaceRequest{Operations: []workspacePacket{second}}, http.StatusOK)
	syncTestExchange(t, s, a, workspaceRequest{Operations: []workspacePacket{first}}, http.StatusOK)
	restarted, err := newWorkspaceSync(s.backups, admin.ID, mapping, s.accounts)
	if err != nil {
		t.Fatal(err)
	}
	s.workspace = restarted
	_, reply := syncTestExchange(t, s, admin, workspaceRequest{}, http.StatusOK)
	if len(reply.Journal) != 2 || reply.Journal[0] != k1 || reply.Journal[1] != k2 || len(reply.Operations) != 2 || !bytes.Equal(reply.Operations[0].Operation, first.Operation) {
		t.Fatal("arrival order changed")
	}
}

func TestWorkspaceSyncRejectsForgedPacketsAndRevokedDevices(t *testing.T) {
	s, devices, _ := syncTestEnvironment(t)
	admin, sender, recipient := devices[0], devices[1], devices[2]
	initial := syncTestRoster(t, devices, 1, "")
	initial.Base, initial.Proof = syncTestBase(t, admin, 1, 0, nil)
	syncTestExchange(t, s, admin, initial, http.StatusOK)

	genuine, _, _ := syncTestOperation(sender, syncTestEditID, "真实")
	forged := genuine
	forged.Operation = bytes.Replace(genuine.Operation, []byte("真实"), []byte("伪造"), 1)
	syncTestExchange(t, s, recipient, workspaceRequest{Operations: []workspacePacket{genuine, forged}}, http.StatusUnprocessableEntity)
	_, unchanged := syncTestExchange(t, s, recipient, workspaceRequest{}, http.StatusOK)
	if len(unchanged.Operations) != 0 {
		t.Fatal("rejected batch persisted its first operation")
	}
	syncTestExchange(t, s, recipient, workspaceRequest{Operations: []workspacePacket{genuine}}, http.StatusOK)

	revocation := syncTestRoster(t, devices, 2, sender.ID)
	revocation.Operations = []workspacePacket{forged}
	syncTestExchange(t, s, admin, revocation, http.StatusUnprocessableEntity)
	syncTestExchange(t, s, sender, initial, http.StatusForbidden)
	_, latest := syncTestExchange(t, s, recipient, initial, http.StatusOK)
	if latest.Roster != revocation.Roster || len(latest.Operations) != 0 {
		t.Fatal("relay did not enforce the latest revocation")
	}
	forkBase := bytes.Replace([]byte(initial.Base), []byte("任务"), []byte("冲突"), 1)
	forkDigest := sha256.Sum256([]byte(baselineDomain + syncTestGroup + "\x00" + string(forkBase)))
	syncTestExchange(t, s, admin, workspaceRequest{Base: string(forkBase), Proof: admin.sign(forkDigest[:])}, http.StatusConflict)
	rebind := syncTestRoster(t, devices, 3, "")
	syncTestExchange(t, s, admin, rebind, http.StatusConflict)

	wrongDevice := route(s, http.MethodPost, "/sync/"+syncTestGroup, recipient.Account, "sync-"+recipient.Account, []byte(syncTestJSON(t, workspaceRequest{Device: admin.ID})), nil)
	if wrongDevice.Code != http.StatusForbidden {
		t.Fatal("accepted a request for a device assigned to another account")
	}
	snapshot := testSnapshot(1)
	backup := route(s, http.MethodPut, snapshotPath(recipient.ID, snapshot), recipient.Account, "sync-"+recipient.Account, snapshot, nil)
	if backup.Code != http.StatusForbidden {
		t.Fatal("workspace sync access leaked backup privileges")
	}
}
