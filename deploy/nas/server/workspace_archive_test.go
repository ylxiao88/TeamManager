package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestWorkspaceArchiveMigratesNumberedLegacyStateWithoutDowngrade(t *testing.T) {
	s, devices, binding := syncTestEnvironment(t)
	admin, sender, reader := devices[0], devices[1], devices[2]
	initial := syncTestRoster(t, devices, 1, "")
	initial.Base, initial.Proof = syncTestBase(t, admin, 1, 0, nil)
	syncTestExchange(t, s, admin, initial, http.StatusOK)
	packet, key, _ := syncTestOperation(sender, syncTestEditID, "legacy")
	syncTestExchange(t, s, sender, workspaceRequest{Operations: []workspacePacket{packet}}, http.StatusOK)
	numbered := s.workspace.state
	numbered.Sequence = 1
	if err := s.workspace.persist(numbered); err != nil {
		t.Fatal(err)
	}
	keyFile, permitFile := testArchivePermit(t, admin)
	testArchiveRestart(t, s, s.backups, admin.ID, binding, keyFile, permitFile)
	if replay := testArchiveReplay(t, s, admin, reader); !slices.Equal(replay, []string{key}) {
		t.Fatal("existing sequence did not survive migration")
	}
	if _, err := newWorkspaceSync(s.backups, admin.ID, binding, s.accounts); err == nil {
		t.Fatal("a signed archive volume opened in legacy mode")
	}
	tampered := s.workspace.state
	tampered.ArchiveFormat = false
	tampered.ArchiveProof = nil
	if err := os.WriteFile(s.workspace.path, []byte(syncTestJSON(t, tampered)), 0600); err != nil {
		t.Fatal(err)
	}
	archive, err := readArchiveConfig(admin.ID, keyFile, permitFile)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := newWorkspaceSync(s.backups, admin.ID, binding, s.accounts, archive); err == nil {
		t.Fatal("a stripped archive manifest was mistaken for unsigned legacy data")
	}
}

func TestWorkspaceArchiveRejectsRestoredCursorBeforeAdmittingUploads(t *testing.T) {
	s, devices, binding := syncTestEnvironment(t)
	admin, sender, reader := devices[0], devices[1], devices[2]
	initial := syncTestRoster(t, devices, 1, "")
	initial.Base, initial.Proof = syncTestBase(t, admin, 1, 0, nil)
	syncTestExchange(t, s, admin, initial, http.StatusOK)
	keyFile, permitFile := testArchivePermit(t, admin)
	testArchiveRestart(t, s, s.backups, admin.ID, binding, keyFile, permitFile)
	first, firstKey, _ := syncTestOperation(sender, syncTestEditID, "before backup")
	testArchiveRequest(t, s, sender, workspaceRequest{Archive: &archiveCursor{}, Operations: []workspacePacket{first}}, http.StatusOK)
	backup := t.TempDir()
	if err := copyArchiveTree(s.workspace.directory, filepath.Join(backup, ".workspace-sync")); err != nil {
		t.Fatal(err)
	}
	cut, cutKey, _ := syncTestOperation(sender, "019acc03-0000-7000-8000-000000000001", "after backup")
	response := testArchiveRequest(t, s, sender, workspaceRequest{Archive: &archiveCursor{}, Operations: []workspacePacket{cut}}, http.StatusOK)
	var page archivePage
	if err := json.Unmarshal([]byte(response.Archive.Page), &page); err != nil {
		t.Fatal(err)
	}
	last := page.Items[len(page.Items)-1]
	cursor := archiveCursor{Context: page.Context, After: last.Sequence, Previous: last.Digest}
	safe, safeKey, _ := syncTestOperation(sender, "019acc03-0000-7000-8000-000000000002", "local pending")
	testArchiveRestart(t, s, backup, admin.ID, binding, keyFile, permitFile)
	testArchiveRequest(t, s, sender, workspaceRequest{Archive: &cursor, Operations: []workspacePacket{safe}}, http.StatusPreconditionFailed)
	if replay := testArchiveReplay(t, s, admin, reader); !slices.Equal(replay, []string{firstKey}) {
		t.Fatal("invalid cursor advanced or forked the restored archive")
	}
	// Recover from the original volume carrying the accepted tail, and retry
	// the same cursor and pending upload. The next sequence is stable.
	testArchiveRestart(t, s, s.backups, admin.ID, binding, keyFile, permitFile)
	testArchiveRequest(t, s, sender, workspaceRequest{Archive: &cursor, Operations: []workspacePacket{safe}}, http.StatusOK)
	if replay := testArchiveReplay(t, s, admin, reader); !slices.Equal(replay, []string{firstKey, cutKey, safeKey}) {
		t.Fatal("restoring the verified tail did not resume without a fork")
	}
}

func TestWorkspaceArchiveRequiresDeviceChallengeWhenEnabled(t *testing.T) {
	t.Setenv("TM_DEVICE_AUTH", "1")
	s, devices, binding := syncTestEnvironment(t)
	admin, sender := devices[0], devices[1]
	initial := syncTestRoster(t, devices, 1, "")
	initial.Base, initial.Proof = syncTestBase(t, admin, 1, 0, nil)
	syncTestExchange(t, s, admin, initial, http.StatusOK)
	keyFile, permitFile := testArchivePermit(t, admin)
	testArchiveRestart(t, s, s.backups, admin.ID, binding, keyFile, permitFile)
	syncTestExchange(t, s, sender, workspaceRequest{}, http.StatusOK)
	testArchiveRequest(t, s, sender, workspaceRequest{Archive: &archiveCursor{}}, http.StatusUnauthorized)
	path := "/sync/" + syncTestGroup + "/archive"
	body := []byte(syncTestJSON(t, workspaceRequest{Device: sender.ID, Archive: &archiveCursor{}}))
	challenge := httptest.NewRecorder()
	s.ServeHTTP(challenge, httptest.NewRequest(http.MethodGet, "/device-challenge", nil))
	nonce := challenge.Header().Get("X-TM-Challenge")
	digest := sha256.Sum256(body)
	message := fmt.Sprintf("tm-nas-request-v1\n%s\n%s\n%s\nPOST\n%s\n%x", syncTestGroup, sender.ID, nonce, path, digest)
	request := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(body))
	request.Header.Set("X-TM-Device", sender.ID)
	request.Header.Set("X-TM-Challenge", nonce)
	request.Header.Set("X-TM-Body", fmt.Sprintf("%x", digest))
	request.Header.Set("X-TM-Signature", fmt.Sprintf("%x", ed25519.Sign(sender.Private, []byte(message))))
	response := httptest.NewRecorder()
	s.ServeHTTP(response, request)
	if response.Code != http.StatusOK {
		t.Fatalf("valid device challenge failed: %d %s", response.Code, response.Body.String())
	}
	replay := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(body))
	replay.Header = request.Header.Clone()
	response = httptest.NewRecorder()
	s.ServeHTTP(response, replay)
	if response.Code != http.StatusUnauthorized {
		t.Fatalf("device challenge was reusable: HTTP %d", response.Code)
	}
}

func testArchivePermit(t *testing.T, admin syncTestDevice) (string, string) {
	t.Helper()
	archive := newSyncDevice(t, "archive", 7)
	dir := t.TempDir()
	keyFile, permitFile := filepath.Join(dir, "seed"), filepath.Join(dir, "permit.json")
	if err := os.WriteFile(keyFile, []byte(hex.EncodeToString(archive.Private.Seed())), 0600); err != nil {
		t.Fatal(err)
	}
	message := archivePermitDomain + syncTestGroup + "\x00" + archive.ID
	permit := archivePermit{syncTestGroup, archive.ID, admin.sign([]byte(message))}
	if err := os.WriteFile(permitFile, []byte(syncTestJSON(t, permit)), 0600); err != nil {
		t.Fatal(err)
	}
	return keyFile, permitFile
}

func testArchiveRestart(t *testing.T, s *service, root, admin, binding, keyFile, permitFile string) {
	t.Helper()
	archive, err := readArchiveConfig(admin, keyFile, permitFile)
	if err != nil {
		t.Fatal(err)
	}
	s.workspace, err = newWorkspaceSync(root, admin, binding, s.accounts, archive)
	if err != nil {
		t.Fatal(err)
	}
}

func testArchiveRequest(t *testing.T, s *service, device syncTestDevice, request workspaceRequest, status int) workspaceResponse {
	t.Helper()
	request.Device = device.ID
	response := route(s, http.MethodPost, "/sync/"+syncTestGroup+"/archive", device.Account, "sync-"+device.Account, []byte(syncTestJSON(t, request)), nil)
	if response.Code != status {
		t.Fatalf("HTTP %d, want %d: %s", response.Code, status, response.Body.String())
	}
	var parsed workspaceResponse
	if status == http.StatusOK {
		if err := json.NewDecoder(response.Body).Decode(&parsed); err != nil {
			t.Fatal(err)
		}
	}
	return parsed
}

func testArchiveReplay(t *testing.T, s *service, admin, member syncTestDevice) []string {
	t.Helper()
	cursor := archiveCursor{}
	var keys []string
	for {
		reply := testArchiveRequest(t, s, member, workspaceRequest{Archive: &cursor}, http.StatusOK)
		proof := reply.Archive
		if proof == nil || proof.Permit.Group != syncTestGroup ||
			!verifyWorkspaceSignature(admin.ID, []byte(archivePermitDomain+syncTestGroup+"\x00"+proof.Permit.Signer), proof.Permit.Signature) ||
			!verifyWorkspaceSignature(proof.Permit.Signer, []byte(archivePageDomain+proof.Page), proof.Signature) {
			t.Fatal("archive page did not have the scoped signing proof")
		}
		var page archivePage
		if err := json.Unmarshal([]byte(proof.Page), &page); err != nil || page.After != cursor.After ||
			len(page.Items) != len(reply.Operations) || len(page.Items) != len(reply.Journal) {
			t.Fatal("archive page proof did not match the returned packets")
		}
		cursor.Context, cursor.Until = page.Context, page.Until
		for index, item := range page.Items {
			packet := reply.Operations[index]
			op, hash, err := readWorkspaceOperation(syncTestGroup, packet)
			if err != nil || hash != item.Digest || item.Key != op.ID+":"+op.Author ||
				item.Sequence <= cursor.After || reply.Journal[index] != item.Key {
				t.Fatal("archive replay changed operation bytes or arrival order")
			}
			cursor.After, cursor.Previous = item.Sequence, item.Digest
			keys = append(keys, item.Key)
		}
		if page.Complete {
			return keys
		}
		if len(page.Items) == 0 {
			t.Fatal("archive replay made no progress")
		}
	}
}

func TestWorkspaceArchiveOverLegacyLimitsAndResume(t *testing.T) {
	for _, test := range []struct {
		name, payload string
		items, batch  int
	}{
		{"count", "edit", 540, 40},
		{"bytes", strings.Repeat("a", 130000), 240, 24},
	} {
		t.Run(test.name, func(t *testing.T) {
			s, devices, binding := syncTestEnvironment(t)
			admin, sender, recipient := devices[0], devices[1], devices[2]
			initial := syncTestRoster(t, devices, 1, "")
			initial.Base, initial.Proof = syncTestBase(t, admin, 1, 0, nil)
			syncTestExchange(t, s, admin, initial, http.StatusOK)
			first, firstKey, _ := syncTestOperation(sender, syncTestEditID, "before migration")
			syncTestExchange(t, s, sender, workspaceRequest{Operations: []workspacePacket{first}}, http.StatusOK)
			keyFile, permitFile := testArchivePermit(t, admin)
			testArchiveRestart(t, s, s.backups, admin.ID, binding, keyFile, permitFile)
			want := []string{firstKey}
			var latest workspacePacket
			for start := 0; start < test.items; start += test.batch {
				var operations []workspacePacket
				for i := start; i < min(start+test.batch, test.items); i++ {
					// IDs run backwards. The page proof must preserve write order.
					id := fmt.Sprintf("019acc02-0000-7000-8000-%012d", test.items-i)
					packet, key, _ := syncTestOperation(sender, id, test.payload)
					operations, want = append(operations, packet), append(want, key)
					latest = packet
				}
				result := testArchiveRequest(t, s, sender, workspaceRequest{Archive: &archiveCursor{},
					Version: workspaceVersion{1, 0}, Operations: operations}, http.StatusOK)
				if len(result.Stored) != len(operations) {
					t.Fatal("archive did not durably accept the batch")
				}
			}
			if len(s.workspace.state.Archives) < 2 {
				t.Fatal("test did not cross the old limit and seal successive segments")
			}
			testArchiveRestart(t, s, s.backups, admin.ID, binding, keyFile, permitFile)
			if got := testArchiveReplay(t, s, admin, recipient); !slices.Equal(got, want) {
				t.Fatalf("post-restart replay has %d keys, want %d in original order", len(got), len(want))
			}
			_, oldAck := syncTestExchange(t, s, sender, workspaceRequest{Operations: []workspacePacket{first, latest}}, http.StatusOK)
			if len(oldAck.Stored) != 2 || oldAck.Journal != nil {
				t.Fatal("legacy sender did not receive storage-only acknowledgement")
			}
			fork, _, _ := syncTestOperation(sender, syncTestEditID, "reused archived ID")
			testArchiveRequest(t, s, sender, workspaceRequest{Archive: &archiveCursor{}, Operations: []workspacePacket{fork}}, http.StatusConflict)
			syncTestExchange(t, s, recipient, workspaceRequest{}, http.StatusUpgradeRequired)
			late, lateKey, _ := syncTestOperation(sender, "019acc03-0000-7000-8000-000000000001", "old member")
			_, oldAck = syncTestExchange(t, s, sender, workspaceRequest{Operations: []workspacePacket{late}}, http.StatusOK)
			if !slices.Equal(oldAck.Stored, []string{lateKey}) || oldAck.Journal != nil {
				t.Fatal("legacy sender could not upload a new offline operation")
			}
			want = append(want, lateKey)

			backup := t.TempDir()
			if err := copyArchiveTree(s.workspace.directory, filepath.Join(backup, ".workspace-sync")); err != nil {
				t.Fatal(err)
			}
			increment, incrementKey, _ := syncTestOperation(sender, "019acc03-0000-7000-8000-000000000002", "after backup")
			testArchiveRequest(t, s, sender, workspaceRequest{Archive: &archiveCursor{}, Operations: []workspacePacket{increment}}, http.StatusOK)
			testArchiveRestart(t, s, backup, admin.ID, binding, keyFile, permitFile)
			if got := testArchiveReplay(t, s, admin, recipient); !slices.Equal(got, want) {
				t.Fatal("backup did not restore its exact checkpoint")
			}
			testArchiveRequest(t, s, sender, workspaceRequest{Archive: &archiveCursor{}, Operations: []workspacePacket{latest, increment}}, http.StatusOK)
			want = append(want, incrementKey)
			if got := testArchiveReplay(t, s, admin, recipient); !slices.Equal(got, want) {
				t.Fatal("restored checkpoint plus replay differed from the original sequence")
			}

			_, _, digest := syncTestOperation(sender, syncTestEditID, "before migration")
			base, proof := syncTestBase(t, admin, 2, 1, [][]string{{firstKey, digest}})
			testArchiveRequest(t, s, admin, workspaceRequest{Archive: &archiveCursor{}, Base: base, Proof: proof}, http.StatusOK)
			if got := testArchiveReplay(t, s, admin, recipient); !slices.Equal(got, want[1:]) {
				t.Fatal("administrator reconnect allowed an archived, settled operation to reappear")
			}
		})
	}
}

func copyArchiveTree(source, destination string) error {
	return filepath.WalkDir(source, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		relative, err := filepath.Rel(source, path)
		if err != nil {
			return err
		}
		dest := filepath.Join(destination, relative)
		if entry.IsDir() {
			return os.Mkdir(dest, 0700)
		}
		content, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		return os.WriteFile(dest, content, 0600)
	})
}

func TestWorkspaceArchiveInterruptedPublicationAndTampering(t *testing.T) {
	s, devices, binding := syncTestEnvironment(t)
	admin, sender, recipient := devices[0], devices[1], devices[2]
	initial := syncTestRoster(t, devices, 1, "")
	initial.Base, initial.Proof = syncTestBase(t, admin, 1, 0, nil)
	syncTestExchange(t, s, admin, initial, http.StatusOK)
	keyFile, permitFile := testArchivePermit(t, admin)
	testArchiveRestart(t, s, s.backups, admin.ID, binding, keyFile, permitFile)
	for i := 0; i < archiveSealItems-1; i += maxSyncExchangeOperations {
		var operations []workspacePacket
		for j := i; j < min(i+maxSyncExchangeOperations, archiveSealItems-1); j++ {
			packet, _, _ := syncTestOperation(sender, fmt.Sprintf("019acc02-0000-7000-8000-%012d", j), "existing")
			operations = append(operations, packet)
		}
		testArchiveRequest(t, s, sender, workspaceRequest{Archive: &archiveCursor{}, Operations: operations}, http.StatusOK)
	}
	last, lastKey, _ := syncTestOperation(sender, syncTestEditID, "seal")
	s.workspace.path = s.workspace.directory // Force manifest publication to fail after the segment is flushed.
	testArchiveRequest(t, s, sender, workspaceRequest{Archive: &archiveCursor{}, Operations: []workspacePacket{last}}, http.StatusInternalServerError)
	testArchiveRestart(t, s, s.backups, admin.ID, binding, keyFile, permitFile)
	if got := testArchiveReplay(t, s, admin, recipient); len(got) != archiveSealItems-1 || slices.Contains(got, lastKey) {
		t.Fatal("interrupted archive publication changed the visible committed workspace")
	}
	testArchiveRequest(t, s, sender, workspaceRequest{Archive: &archiveCursor{}, Operations: []workspacePacket{last}}, http.StatusOK)
	testArchiveRestart(t, s, s.backups, admin.ID, binding, keyFile, permitFile)
	got := testArchiveReplay(t, s, admin, recipient)
	if len(got) != archiveSealItems || got[len(got)-1] != lastKey {
		t.Fatal("retry did not seal the archive exactly once")
	}
	corruptState := t.TempDir()
	corruptDir := filepath.Join(corruptState, ".workspace-sync")
	if err := copyArchiveTree(s.workspace.directory, corruptDir); err != nil {
		t.Fatal(err)
	}
	changed := s.workspace.state
	changed.Receipts = map[string]string{lastKey: s.workspace.archive.index[lastKey].digest}
	if err := os.WriteFile(filepath.Join(corruptDir, "state.json"), []byte(syncTestJSON(t, changed)), 0600); err != nil {
		t.Fatal(err)
	}
	fresh, err := readArchiveConfig(admin.ID, keyFile, permitFile)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := newWorkspaceSync(corruptState, admin.ID, binding, s.accounts, fresh); err == nil {
		t.Fatal("an unsigned state mutation hid an archive record")
	}
	path := s.workspace.archive.segmentPath(s.workspace.state.Archives[0].Digest)
	file, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := file.WriteString("\n"); err != nil {
		t.Fatal(err)
	}
	file.Close()
	fresh, err = readArchiveConfig(admin.ID, keyFile, permitFile)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := newWorkspaceSync(s.backups, admin.ID, binding, s.accounts, fresh); err == nil {
		t.Fatal("tampered segment was accepted during restart")
	}
}
