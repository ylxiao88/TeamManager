package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

var canonicalUUID = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
var workspaceSyncPath = regexp.MustCompile(`^/sync/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$`)
var hexDigest = regexp.MustCompile(`^[0-9a-f]{64}$`)

const (
	rosterDomain    = "tm-workgroup-roster-v1\x00"
	baselineDomain  = "teammanager/workspace-baseline/1\x00"
	operationDomain = "teammanager/workspace-operation/1\x00"

	maxSyncMembers               = 128
	maxSyncRequest               = 16 * 1024 * 1024
	maxSyncBaseline              = 4_500_000
	maxSyncRoster                = 128 * 1024
	maxSyncOperation             = 850_000
	maxSyncReplyOperationsBytes  = 4_000_000
	maxSyncExchangeOperations    = 48
	maxSyncStoredOperations      = 512
	maxSyncStoredOperationsBytes = 24 * 1024 * 1024
	maxSyncReceipts              = 100_000
	maxSyncStore                 = 64 * 1024 * 1024
)

// Numbers are explicit because encoding/json serializes []byte as base64.
type workspaceSignature []int

func (s workspaceSignature) bytes() ([]byte, bool) {
	if len(s) != ed25519.SignatureSize {
		return nil, false
	}
	bytes := make([]byte, len(s))
	for i, n := range s {
		if n < 0 || n > 255 {
			return nil, false
		}
		bytes[i] = byte(n)
	}
	return bytes, true
}

type workspaceRoster struct {
	Group    string            `json:"group_id"`
	Name     string            `json:"name"`
	Admin    string            `json:"admin"`
	Revision uint64            `json:"revision"`
	Expires  int64             `json:"valid_until_ms"`
	Members  []workspaceMember `json:"members"`
}

type workspaceMember struct {
	Device  string `json:"device_id"`
	ID      string `json:"member_id"`
	Revoked bool   `json:"revoked"`
}

func (r workspaceRoster) member(device string) (workspaceMember, bool) {
	for _, member := range r.Members {
		if member.Device == device {
			return member, true
		}
	}
	return workspaceMember{}, false
}

func (r workspaceRoster) active(device string) bool {
	member, found := r.member(device)
	return found && !member.Revoked
}

type workspaceVersion [2]uint64

func (v workspaceVersion) newer(than workspaceVersion) bool {
	return v[0] > than[0] || v[0] == than[0] && v[1] > than[1]
}

type workspaceBaseline struct {
	Revision       uint64                     `json:"revision"`
	Head           uint64                     `json:"peerReceiptHead"`
	Receipts       [][]string                 `json:"peerReceipts"`
	PeerOperations bool                       `json:"peerOperations"`
	Data           map[string]json.RawMessage `json:"data"`
}

func (b workspaceBaseline) version() workspaceVersion {
	return workspaceVersion{b.Revision, b.Head}
}

type workspacePacket struct {
	Operation json.RawMessage    `json:"operation"`
	Signature workspaceSignature `json:"signature"`
}

type workspaceOperation struct {
	Group   string            `json:"group"`
	Author  string            `json:"author"`
	ID      string            `json:"id"`
	Actor   *string           `json:"actor"`
	At      time.Time         `json:"at"`
	Action  string            `json:"action"`
	Payload json.RawMessage   `json:"payload"`
	Changes []json.RawMessage `json:"changes"`
}

type workspaceStoredOperation struct {
	Packet   workspacePacket `json:"packet"`
	Digest   string          `json:"digest"`
	Sequence uint64          `json:"sequence,omitempty"`
}

type workspaceRequest struct {
	Device          string             `json:"device"`
	Roster          string             `json:"roster,omitempty"`
	RosterSignature workspaceSignature `json:"roster_signature,omitempty"`
	Base            string             `json:"base,omitempty"`
	Proof           workspaceSignature `json:"proof,omitempty"`
	Operations      []workspacePacket  `json:"operations"`
	Known           []string           `json:"known"`
	Version         workspaceVersion   `json:"version"`
	Archive         *archiveCursor     `json:"archive,omitempty"`
}

type workspaceResponse struct {
	Roster          string             `json:"roster"`
	RosterSignature workspaceSignature `json:"roster_signature"`
	Base            string             `json:"base,omitempty"`
	Proof           workspaceSignature `json:"proof,omitempty"`
	Operations      []workspacePacket  `json:"operations"`
	Stored          []string           `json:"stored"`
	Journal         []string           `json:"journal"`
	Archive         *archivePageProof  `json:"archive,omitempty"`
}

type workspaceState struct {
	Group           string                              `json:"group"`
	Roster          string                              `json:"roster"`
	RosterSignature workspaceSignature                  `json:"roster_signature"`
	Base            string                              `json:"base,omitempty"`
	Proof           workspaceSignature                  `json:"proof,omitempty"`
	Operations      map[string]workspaceStoredOperation `json:"operations"`
	Receipts        map[string]string                   `json:"receipts"`
	Archives        []archiveSegment                    `json:"archives,omitempty"`
	Sequence        uint64                              `json:"sequence,omitempty"`
	ArchiveProof    workspaceSignature                  `json:"archive_proof,omitempty"`
	ArchiveFormat   bool                                `json:"archive_format,omitempty"`
}

func (s workspaceState) archiveSigned() bool {
	return s.ArchiveFormat || len(s.Archives) != 0 || len(s.ArchiveProof) != 0
}

type workspaceSync struct {
	peerFile   string
	deviceAuth *challenges
	admin      string
	accounts   map[string]map[string]bool
	root       string
	directory  string
	path       string
	mutex      sync.Mutex
	state      workspaceState
	presence   map[string]presenceLease
	archive    *workspaceArchive
	needsSync  bool
	pending    chan struct{}
	// 成员名单按 peers.json 的 mtime/大小失效缓存，避免每个请求重复读取解析，
	// 同时保证名单变更立即生效。
	membersMu   sync.Mutex
	membersInfo os.FileInfo
	membersList map[string]bool
}

func newWorkspaceSync(backups, admin, rawAccounts string, accounts map[string]accountCredentials, archives ...*workspaceArchive) (*workspaceSync, error) {
	if !validDeviceID(admin) || len(rawAccounts) > maxSyncRoster {
		return nil, errors.New("invalid workspace sync administrator or account map")
	}
	var bindings map[string][]string
	if err := json.Unmarshal([]byte(rawAccounts), &bindings); err != nil || len(bindings) == 0 || len(bindings) > maxSyncMembers {
		return nil, errors.New("TM_SYNC_ACCOUNTS must map existing account names to device ID arrays")
	}
	registered := make(map[string]map[string]bool, len(bindings))
	seen := make(map[string]bool)
	for account, devices := range bindings {
		if credentials, ok := accounts[account]; !ok || credentials.loopbackOnly || len(devices) == 0 {
			return nil, errors.New("workspace sync requires existing non-diagnostic accounts with registered devices")
		}
		registered[account] = make(map[string]bool, len(devices))
		for _, device := range devices {
			if !validDeviceID(device) || seen[device] || len(seen) >= maxSyncMembers {
				return nil, errors.New("invalid or duplicate device in TM_SYNC_ACCOUNTS")
			}
			seen[device] = true
			registered[account][device] = true
		}
	}
	if !seen[admin] {
		return nil, errors.New("TM_SYNC_ACCOUNTS must include the workspace administrator device")
	}
	dir := filepath.Join(backups, ".workspace-sync")
	s := &workspaceSync{admin: admin, accounts: registered, root: backups, directory: dir, path: filepath.Join(dir, "state.json"), pending: make(chan struct{}, 16)}
	if err := os.Mkdir(dir, 0700); err != nil && !errors.Is(err, fs.ErrExist) {
		return nil, fmt.Errorf("create workspace sync directory: %w", err)
	}
	if err := verifyDirectory(dir); err != nil {
		return nil, err
	}
	state, err := s.load()
	if err != nil {
		return nil, fmt.Errorf("load workspace sync state: %w", err)
	}
	s.state = state
	if len(archives) != 0 {
		s.archive = archives[0]
	}
	if s.archive == nil {
		marked, err := archiveFormatMarked(filepath.Join(dir, "archive"))
		if err != nil {
			return nil, err
		}
		if marked || state.archiveSigned() {
			return nil, errors.New("workspace contains signed archive state and requires its archive configuration")
		}
	}
	if s.archive != nil {
		if seen[s.archive.permit.Signer] {
			return nil, errors.New("archive signer cannot be a workspace device")
		}
		s.archive.dir = filepath.Join(dir, "archive")
		if err := os.Mkdir(s.archive.dir, 0700); err != nil && !errors.Is(err, fs.ErrExist) {
			return nil, err
		}
		if err := verifyDirectory(s.archive.dir); err != nil {
			return nil, err
		}
		if err := s.archive.load(state); err != nil {
			return nil, err
		}
		if err := s.archive.cleanUnpublished(); err != nil {
			return nil, err
		}
	}
	if os.Getenv("TM_DEVICE_AUTH") == "1" {
		s.deviceAuth = newChallenges()
	}
	return s, nil
}

func verifyWorkspaceSignature(device string, signed []byte, signature workspaceSignature) bool {
	if !validDeviceID(device) {
		return false
	}
	key, _ := deviceEncoding.DecodeString(device)
	raw, ok := signature.bytes()
	return ok && ed25519.Verify(ed25519.PublicKey(key), signed, raw)
}

func readWorkspaceRoster(admin, group, raw string, sig workspaceSignature) (workspaceRoster, error) {
	var roster workspaceRoster
	if len(raw) > maxSyncRoster || !verifyWorkspaceSignature(admin, []byte(rosterDomain+raw), sig) ||
		json.Unmarshal([]byte(raw), &roster) != nil || roster.Group != group || roster.Admin != admin ||
		roster.Revision == 0 || roster.Expires <= 0 || len(roster.Members) == 0 || len(roster.Members) > maxSyncMembers {
		return roster, errors.New("invalid signed workspace roster")
	}
	devices := make(map[string]bool, len(roster.Members))
	members := make(map[string]bool, len(roster.Members))
	for _, member := range roster.Members {
		if !validDeviceID(member.Device) || !canonicalUUID.MatchString(member.ID) || devices[member.Device] || members[member.ID] {
			return roster, errors.New("invalid workspace roster membership")
		}
		devices[member.Device] = true
		members[member.ID] = true
	}
	if !roster.active(admin) {
		return roster, errors.New("workspace administrator is missing")
	}
	return roster, nil
}

func workspaceOperationKey(key string) bool {
	id, author, ok := strings.Cut(key, ":")
	return ok && canonicalUUID.MatchString(id) && validDeviceID(author)
}

func readWorkspaceBaseline(admin, group, raw string, sig workspaceSignature) (workspaceBaseline, error) {
	var base workspaceBaseline
	if len(raw) > maxSyncBaseline {
		return base, errors.New("workspace baseline exceeds size limit")
	}
	digest := sha256.Sum256([]byte(baselineDomain + group + "\x00" + raw))
	if !verifyWorkspaceSignature(admin, digest[:], sig) || json.Unmarshal([]byte(raw), &base) != nil ||
		!base.PeerOperations || base.Revision == 0 || base.Data == nil || len(base.Receipts) > 256 {
		return base, errors.New("invalid signed workspace baseline")
	}
	if len(base.Receipts) > 0 && base.Head == 0 {
		return base, errors.New("invalid workspace receipt sequence")
	}
	for _, receipt := range base.Receipts {
		if len(receipt) != 2 || !workspaceOperationKey(receipt[0]) || !hexDigest.MatchString(strings.TrimPrefix(receipt[1], "withdrawn:")) {
			return base, errors.New("invalid signed workspace receipt")
		}
	}
	return base, nil
}

func readWorkspaceOperation(group string, packet workspacePacket) (workspaceOperation, string, error) {
	var op workspaceOperation
	body := packet.Operation
	if len(body) == 0 || len(body)+len(operationDomain) > maxSyncOperation {
		return op, "", errors.New("invalid workspace operation size")
	}
	var compact bytes.Buffer
	if !utf8.Valid(body) || json.Compact(&compact, body) != nil || !bytes.Equal(body, compact.Bytes()) {
		return op, "", errors.New("workspace operation is not compact UTF-8 JSON")
	}
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.DisallowUnknownFields()
	if dec.Decode(&op) != nil || op.Group != group || !canonicalUUID.MatchString(op.ID) ||
		op.At.IsZero() || op.Payload == nil || op.Changes == nil || op.Action == "" || len(op.Action) > 64 {
		return op, "", errors.New("invalid workspace operation")
	}
	signed := append([]byte(operationDomain), body...)
	if !verifyWorkspaceSignature(op.Author, signed, packet.Signature) {
		return op, "", errors.New("invalid workspace operation signature")
	}
	return op, fmt.Sprintf("%x", sha256.Sum256(signed)), nil
}

func (s *workspaceSync) load() (workspaceState, error) {
	state := workspaceState{Operations: make(map[string]workspaceStoredOperation), Receipts: make(map[string]string)}
	metadata, err := os.Lstat(s.path)
	if errors.Is(err, fs.ErrNotExist) {
		return state, nil
	}
	if err != nil {
		return state, err
	}
	if !metadata.Mode().IsRegular() || metadata.Size() > maxSyncStore {
		return state, errors.New("invalid workspace storage file")
	}
	data, err := os.ReadFile(s.path)
	if err != nil {
		return state, err
	}
	if err := json.Unmarshal(data, &state); err != nil {
		return state, err
	}
	if !canonicalUUID.MatchString(state.Group) || state.Operations == nil || state.Receipts == nil ||
		len(state.Operations) > maxSyncStoredOperations || len(state.Receipts) > maxSyncReceipts {
		return state, errors.New("invalid workspace storage format")
	}
	if _, err = readWorkspaceRoster(s.admin, state.Group, state.Roster, state.RosterSignature); err != nil {
		return state, err
	}
	if state.Base != "" {
		if _, err = readWorkspaceBaseline(s.admin, state.Group, state.Base, state.Proof); err != nil {
			return state, err
		}
	}
	for key, stored := range state.Operations {
		op, digest, err := readWorkspaceOperation(state.Group, stored.Packet)
		if err != nil || op.ID+":"+op.Author != key || digest != stored.Digest {
			return state, errors.New("invalid stored workspace operation")
		}
	}
	if state.Sequence != 0 {
		sequences := make(map[uint64]bool, len(state.Operations))
		for _, stored := range state.Operations {
			if stored.Sequence == 0 || stored.Sequence > state.Sequence || sequences[stored.Sequence] {
				return state, errors.New("invalid live workspace sequence")
			}
			sequences[stored.Sequence] = true
		}
	}
	return state, nil
}

func (s *workspaceSync) persist(state workspaceState) error {
	if s.archive != nil {
		state.ArchiveFormat = true
		digest, err := archiveStateDigest(state)
		if err != nil {
			return err
		}
		state.ArchiveProof = s.archive.sign(archiveStateDomain, digest)
	}
	file, err := os.CreateTemp(s.directory, ".upload-sync-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	defer file.Close()
	encoder := json.NewEncoder(file)
	encoder.SetEscapeHTML(false)
	if err = encoder.Encode(state); err != nil {
		return err
	}
	if err = file.Sync(); err != nil {
		return err
	}
	if err = file.Close(); err != nil {
		return err
	}
	if err = replaceWorkspaceState(file.Name(), s.path); err != nil {
		return err
	}
	// Future requests must see the revision that was actually published, even
	// if a subsequent directory flush fails and the sender receives no receipt.
	s.state = state
	s.needsSync = true
	return nil
}

func (s *workspaceSync) syncPublishedState() error {
	if !s.needsSync {
		return nil
	}
	if err := syncParents(s.directory, s.root); err != nil {
		return err
	}
	if s.archive != nil {
		if err := s.archive.markFormat(); err != nil {
			return err
		}
	}
	s.needsSync = false
	return nil
}

func (s *workspaceSync) exchange(w http.ResponseWriter, r *http.Request, account, group string) {
	devices := s.accounts[account]
	if s.peerFile != "" && account == "@device" && s.deviceAuth != nil && r.Header.Get("X-TM-Device") != "" {
		devices = map[string]bool{r.Header.Get("X-TM-Device"): true}
	}
	if len(devices) == 0 {
		http.Error(w, "This account cannot use workspace sync", http.StatusForbidden)
		return
	}
	signed := r.Header.Get("X-TM-Device")
	isArchive := strings.HasSuffix(r.URL.Path, "/archive")
	if isArchive && s.deviceAuth != nil && signed == "" {
		w.Header().Set("X-TM-Require-Device", "1")
		http.Error(w, "Workspace archive requires device authentication", http.StatusUnauthorized)
		return
	}
	var digest [32]byte
	if signed != "" {
		hexDigest := r.Header.Get("X-TM-Body")
		if len(hexDigest) != 64 {
			http.Error(w, "Missing device digest", 401)
			return
		}
		if _, err := hex.Decode(digest[:], []byte(hexDigest)); err != nil {
			http.Error(w, "Device authentication failed", 401)
			return
		}
		if _, busy := s.deviceAuth.busy.LoadOrStore(signed, true); busy {
			http.Error(w, "Device is busy", 429)
			return
		}
		defer s.deviceAuth.busy.Delete(signed)
	}
	select {
	case s.pending <- struct{}{}:
		defer func() { <-s.pending }()
	default:
		w.Header().Set("Retry-After", "2")
		http.Error(w, "Workspace sync is busy", http.StatusServiceUnavailable)
		return
	}
	controller := http.NewResponseController(w)
	if controller.SetReadDeadline(time.Now().Add(30*time.Second)) == nil {
		defer controller.SetReadDeadline(time.Time{})
	}
	var body io.Reader = http.MaxBytesReader(w, r.Body, maxSyncRequest)
	if signed != "" {
		// 先读取并校验消息体，再消费一次性 nonce：截断或畸形的请求不应烧掉挑战。
		raw, err := io.ReadAll(body)
		if err != nil || sha256.Sum256(raw) != digest {
			http.Error(w, "Device authentication failed", 401)
			return
		}
		if !s.verifyRequest(r, group, digest) {
			http.Error(w, "Device authentication failed", 401)
			return
		}
		body = bytes.NewReader(raw)
	}
	decoder := json.NewDecoder(body)
	decoder.DisallowUnknownFields()
	var request workspaceRequest
	if err := decoder.Decode(&request); err != nil || decoder.Decode(new(json.RawMessage)) != io.EOF {
		http.Error(w, "Malformed or oversized workspace exchange", http.StatusBadRequest)
		return
	}
	if !devices[request.Device] || (signed != "" && request.Device != signed) {
		http.Error(w, "This account cannot sync for this device", http.StatusForbidden)
		return
	}
	if !canonicalUUID.MatchString(group) || (request.Archive != nil) != isArchive ||
		(isArchive && s.archive == nil) {
		http.Error(w, "Invalid workspace archive request", http.StatusBadRequest)
		return
	}
	if len(request.Operations) > maxSyncExchangeOperations || len(request.Known) > 512 ||
		(request.Roster == "") != (len(request.RosterSignature) == 0) ||
		(request.Base == "") != (len(request.Proof) == 0) {
		http.Error(w, "Invalid workspace exchange limits or signatures", http.StatusBadRequest)
		return
	}
	s.mutex.Lock()
	response, status, err := s.apply(group, request)
	s.mutex.Unlock()
	if err != nil {
		if status == http.StatusInternalServerError {
			log.Printf("Workspace sync state error: %v", err)
			err = errors.New("Workspace sync storage error")
		}
		http.Error(w, err.Error(), status)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	encoder := json.NewEncoder(w)
	encoder.SetEscapeHTML(false)
	_ = encoder.Encode(response)
}

func (s *workspaceSync) apply(group string, request workspaceRequest) (workspaceResponse, int, error) {
	response := workspaceResponse{Operations: []workspacePacket{}, Stored: []string{}, Journal: []string{}}
	state := s.state
	if (state.Group != "" && state.Group != group) || (s.archive != nil && s.archive.permit.Group != group) {
		return response, http.StatusForbidden, errors.New("Workspace group does not match this service")
	}
	roster := workspaceRoster{}
	if state.Roster != "" {
		var err error
		roster, err = readWorkspaceRoster(s.admin, group, state.Roster, state.RosterSignature)
		if err != nil {
			return response, http.StatusInternalServerError, err
		}
	}
	if request.Roster != "" {
		incoming, err := readWorkspaceRoster(s.admin, group, request.Roster, request.RosterSignature)
		if err != nil {
			return response, http.StatusForbidden, err
		}
		if incoming.Revision == roster.Revision && request.Roster != state.Roster {
			return response, http.StatusConflict, errors.New("Conflicting roster at the same revision")
		}
		if incoming.Revision > roster.Revision {
			if s.archive != nil && incoming.active(s.archive.permit.Signer) {
				return response, http.StatusConflict, errors.New("Workspace archive identity cannot be a member")
			}
			if roster.Revision > 0 && incoming.Name != roster.Name {
				return response, http.StatusConflict, errors.New("Workspace roster name changed")
			}
			for _, member := range roster.Members {
				current, found := incoming.member(member.Device)
				if !found || current.ID != member.ID || member.Revoked && !current.Revoked {
					return response, http.StatusConflict, errors.New("Invalid membership transition")
				}
			}
			if roster.Revision == 0 && !incoming.active(request.Device) {
				return response, http.StatusForbidden, errors.New("Device cannot initialize this workspace")
			}
			roster = incoming
			state.Group, state.Roster, state.RosterSignature = group, request.Roster, request.RosterSignature
			// A malformed operation or an exhausted queue must not delay a
			// valid, newer administrator revocation.
			if err := s.persist(state); err != nil {
				return response, http.StatusInternalServerError, err
			}
			if err := s.syncPublishedState(); err != nil {
				return response, http.StatusInternalServerError, err
			}
		}
	}
	if !roster.active(request.Device) || roster.Expires <= time.Now().UnixMilli() {
		return response, http.StatusForbidden, errors.New("Device does not have current workspace membership")
	}

	changed := s.archive != nil && !state.archiveSigned()
	// Copy mutable state before applying writes. Every check must finish before
	// disk publication or the receipt that acknowledges the request.
	if request.Base != "" || len(request.Operations) != 0 || s.archive != nil && state.Sequence == 0 {
		state.Operations = copyWorkspaceMap(state.Operations)
	}
	base := workspaceBaseline{}
	if state.Base != "" {
		if err := json.Unmarshal([]byte(state.Base), &base); err != nil {
			return response, http.StatusInternalServerError, err
		}
	}
	if request.Base != "" {
		incoming, err := readWorkspaceBaseline(s.admin, group, request.Base, request.Proof)
		if err != nil {
			return response, http.StatusUnprocessableEntity, err
		}
		if incoming.version() == base.version() && request.Base != state.Base {
			return response, http.StatusConflict, errors.New("Different signed workspace data at the same version")
		}
		if incoming.version().newer(base.version()) {
			if incoming.Head < base.Head {
				return response, http.StatusConflict, errors.New("Workspace receipt sequence moved backwards")
			}
			state.Receipts = copyWorkspaceMap(state.Receipts)
			for _, receipt := range incoming.Receipts {
				key, digest := receipt[0], receipt[1]
				if previous, exists := state.Receipts[key]; exists && previous != digest {
					return response, http.StatusConflict, errors.New("Conflicting signed workspace receipts")
				}
				if archived, exists := s.archiveEntry(key); exists && archived.digest != strings.TrimPrefix(digest, "withdrawn:") {
					return response, http.StatusConflict, errors.New("Signed receipt conflicts with archived operation")
				}
				state.Receipts[key] = digest
				delete(state.Operations, key)
			}
			if len(state.Receipts) > maxSyncReceipts {
				return response, http.StatusInsufficientStorage, errors.New("Workspace sync receipt capacity reached")
			}
			base = incoming
			state.Base, state.Proof = request.Base, request.Proof
			changed = true
		}
	}
	if state.Base == "" && len(request.Operations) != 0 {
		return response, http.StatusConflict, errors.New("Workspace has no signed baseline")
	}
	operationBytes := 0
	sequence := state.Sequence
	if s.archive != nil && sequence == 0 && len(state.Operations) != 0 {
		for _, key := range orderedWorkspaceKeys(state.Operations) {
			operation := state.Operations[key]
			sequence++
			operation.Sequence = sequence
			state.Operations[key] = operation
		}
		changed = true
	}
	for _, operation := range state.Operations {
		sequence = max(sequence, operation.Sequence)
		operationBytes += len(operation.Packet.Operation)
	}
	if request.Archive != nil {
		state.Sequence = sequence
		if _, _, status, err := s.archive.resolveCursor(*request.Archive, state); err != nil {
			return response, status, err
		}
	}
	seen := make(map[string]bool, len(request.Operations))
	for _, packet := range request.Operations {
		op, digest, err := readWorkspaceOperation(group, packet)
		if err != nil || !roster.active(op.Author) {
			return response, http.StatusUnprocessableEntity, errors.New("Invalid or revoked workspace operation")
		}
		key := op.ID + ":" + op.Author
		if done := state.Receipts[key]; done != "" {
			if strings.TrimPrefix(done, "withdrawn:") != digest {
				return response, http.StatusConflict, errors.New("Workspace operation ID has already been used")
			}
		} else if existing, found := state.Operations[key]; found {
			if existing.Digest != digest {
				return response, http.StatusConflict, errors.New("Workspace operation ID conflicts with a stored operation")
			}
		} else if archived, found := s.archiveEntry(key); found {
			if archived.digest != digest {
				return response, http.StatusConflict, errors.New("Workspace operation ID conflicts with an archived operation")
			}
		} else {
			operationBytes += len(packet.Operation)
			if s.archive == nil && (len(state.Operations) >= maxSyncStoredOperations || operationBytes > maxSyncStoredOperationsBytes) {
				return response, http.StatusInsufficientStorage, errors.New("Workspace pending operation capacity reached")
			}
			if sequence == ^uint64(0) {
				return response, http.StatusInsufficientStorage, errors.New("Workspace sequence capacity reached")
			}
			sequence++
			state.Operations[key] = workspaceStoredOperation{Packet: packet, Digest: digest, Sequence: sequence}
			changed = true
		}
		if !seen[key] {
			seen[key] = true
			response.Stored = append(response.Stored, key)
		}
	}
	var archived []archiveEntry
	if s.archive != nil || state.Sequence != 0 {
		state.Sequence = sequence
	}
	if s.archive != nil {
		var err error
		archived, err = s.archive.seal(&state, operationBytes)
		if err != nil {
			return response, http.StatusInternalServerError, err
		}
		changed = changed || len(archived) != 0
	}
	if changed {
		if err := s.persist(state); err != nil {
			return response, http.StatusInternalServerError, err
		}
		for _, entry := range archived {
			s.archive.index[entry.key] = entry
		}
		if len(archived) != 0 {
			s.archive.order = append(s.archive.order, archived...)
		}
	}
	if err := s.syncPublishedState(); err != nil {
		return response, http.StatusInternalServerError, err
	}
	response.Roster, response.RosterSignature = state.Roster, state.RosterSignature
	if base.version().newer(request.Version) {
		response.Base, response.Proof = state.Base, state.Proof
	}
	if request.Archive != nil {
		var known []string
		if request.Device == s.admin {
			known = request.Known
		}
		status, err := s.archive.makePage(*request.Archive, state, roster, base.version(), known, &response)
		return response, status, err
	}
	if s.archive != nil && len(state.Archives) != 0 {
		status, err := s.archive.legacyPage(state, roster, seen, request.Known, &response)
		return response, status, err
	}
	for _, key := range request.Known {
		seen[key] = true
	}
	for _, key := range orderedWorkspaceKeys(state.Operations) {
		_, origin, _ := strings.Cut(key, ":")
		if roster.active(origin) {
			response.Journal = append(response.Journal, key)
		}
	}
	responseBytes := 0
	for _, key := range response.Journal {
		if seen[key] {
			continue
		}
		packet := state.Operations[key].Packet
		responseBytes += len(packet.Operation) + 512
		if responseBytes > maxSyncReplyOperationsBytes || len(response.Operations) >= maxSyncExchangeOperations {
			break
		}
		response.Operations = append(response.Operations, packet)
	}
	return response, http.StatusOK, nil
}

func orderedWorkspaceKeys(operations map[string]workspaceStoredOperation) []string {
	keys := make([]string, 0, len(operations))
	for key := range operations {
		keys = append(keys, key)
	}
	// Legacy entries all have sequence zero and retain their original UUID order.
	sort.Slice(keys, func(i, j int) bool {
		a, b := operations[keys[i]].Sequence, operations[keys[j]].Sequence
		if a == b {
			return keys[i] < keys[j]
		}
		return a < b
	})
	return keys
}

func (s *workspaceSync) archiveEntry(key string) (archiveEntry, bool) {
	if s.archive == nil {
		return archiveEntry{}, false
	}
	entry, ok := s.archive.index[key]
	return entry, ok
}

func copyWorkspaceMap[T any](source map[string]T) map[string]T {
	copy := make(map[string]T, len(source))
	for key, value := range source {
		copy[key] = value
	}
	return copy
}
