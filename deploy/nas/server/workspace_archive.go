package main

import (
	"bufio"
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
)

const (
	archivePermitDomain  = "teammanager/workspace-archive-permit/1\x00"
	archiveSegmentDomain = "teammanager/workspace-archive-segment/1\x00"
	archivePageDomain    = "teammanager/workspace-archive-page/1\x00"
	archiveStateDomain   = "teammanager/workspace-archive-state/1\x00"
	archiveFormatMarker  = ".archive-format-v1"
	archiveSealItems     = 256
	archiveSealBytes     = 12 * 1024 * 1024
)

var workspaceArchivePath = regexp.MustCompile(`^/sync/([0-9a-f-]{36})/archive$`)

type archivePermit struct {
	Group     string             `json:"group"`
	Signer    string             `json:"signer"`
	Signature workspaceSignature `json:"signature"`
}

type archiveSegment struct {
	Digest    string             `json:"digest"`
	Signature workspaceSignature `json:"signature"`
}

type archiveRecord struct {
	Key string `json:"key"`
	workspaceStoredOperation
}

type archiveEntry struct {
	key, digest, segment string
	sequence             uint64
	offset               int64
	length               int
}

type workspaceArchive struct {
	permit archivePermit
	key    ed25519.PrivateKey
	dir    string
	index  map[string]archiveEntry
	order  []archiveEntry
}

type archiveCursor struct {
	Context  string `json:"context"`
	After    uint64 `json:"after"`
	Previous string `json:"previous"`
	Until    uint64 `json:"until,omitempty"`
}

type archivePageItem struct {
	Key      string `json:"key"`
	Digest   string `json:"digest"`
	Sequence uint64 `json:"sequence"`
}

type archivePage struct {
	Group    string            `json:"group"`
	Context  string            `json:"context"`
	After    uint64            `json:"after"`
	Until    uint64            `json:"until"`
	Complete bool              `json:"complete"`
	Items    []archivePageItem `json:"items"`
	Version  workspaceVersion  `json:"version"`
}

type archivePageProof struct {
	Permit    archivePermit      `json:"permit"`
	Page      string             `json:"page"`
	Signature workspaceSignature `json:"signature"`
}

func readArchiveConfig(admin, keyFile, permitFile string) (*workspaceArchive, error) {
	if keyFile == "" && permitFile == "" {
		return nil, nil
	}
	if keyFile == "" || permitFile == "" {
		return nil, errors.New("both archive key and archive permit are required")
	}
	raw, err := readArchiveConfigFile(keyFile, 128)
	if err != nil {
		return nil, fmt.Errorf("read workspace archive key: %w", err)
	}
	var seed [ed25519.SeedSize]byte
	encoded := bytes.TrimSpace(raw)
	if len(encoded) != hex.EncodedLen(len(seed)) {
		clear(raw)
		return nil, errors.New("invalid workspace archive key format")
	}
	n, err := hex.Decode(seed[:], encoded)
	clear(raw)
	defer clear(seed[:])
	if err != nil || n != len(seed) {
		return nil, errors.New("invalid workspace archive key format")
	}
	key := ed25519.NewKeyFromSeed(seed[:])
	raw, err = readArchiveConfigFile(permitFile, 4096)
	if err != nil {
		return nil, fmt.Errorf("read workspace archive permit: %w", err)
	}
	var permit archivePermit
	if !readPresenceJSON(raw, &permit) {
		return nil, errors.New("invalid workspace archive permit format")
	}
	signer := deviceEncoding.EncodeToString(key.Public().(ed25519.PublicKey))
	if admin == signer || permit.Signer != signer || !canonicalUUID.MatchString(permit.Group) ||
		!verifyWorkspaceSignature(admin, []byte(archivePermitDomain+permit.Group+"\x00"+signer), permit.Signature) {
		return nil, errors.New("workspace archive permit signature, group or signer is invalid")
	}
	return &workspaceArchive{permit: permit, key: key, index: make(map[string]archiveEntry)}, nil
}

func newArchiveKey(args []string) error {
	flags := flag.NewFlagSet("new-archive-key", flag.ContinueOnError)
	path := flags.String("out", "", "new restricted local seed file")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if *path == "" || flags.NArg() != 0 {
		return errors.New("new-archive-key requires -out")
	}
	pub, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return err
	}
	defer clear(key)
	file, err := os.OpenFile(*path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	seed := key.Seed()
	defer clear(seed)
	var encoded [ed25519.SeedSize*2 + 1]byte
	defer clear(encoded[:])
	hex.Encode(encoded[:], seed)
	encoded[len(encoded)-1] = '\n'
	_, writeErr := file.Write(encoded[:])
	syncErr := file.Sync()
	closeErr := file.Close()
	if err := errors.Join(writeErr, syncErr, closeErr); err != nil {
		return err
	}
	fmt.Println(deviceEncoding.EncodeToString(pub))
	return nil
}

func readArchiveConfigFile(path string, limit int64) ([]byte, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	metadata, err := file.Stat()
	if err != nil || !metadata.Mode().IsRegular() || metadata.Size() > limit {
		return nil, errors.New("invalid workspace archive configuration file")
	}
	return io.ReadAll(io.LimitReader(file, limit))
}

func (a *workspaceArchive) sign(domain string, raw []byte) workspaceSignature {
	message := append([]byte(domain), raw...)
	proof := make(workspaceSignature, ed25519.SignatureSize)
	for i, octet := range ed25519.Sign(a.key, message) {
		proof[i] = int(octet)
	}
	return proof
}

func archiveStateDigest(state workspaceState) ([]byte, error) {
	state.ArchiveProof = nil
	hash := sha256.New()
	encoder := json.NewEncoder(hash)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(state); err != nil {
		return nil, err
	}
	return hash.Sum(nil), nil
}

func (a *workspaceArchive) segmentPath(digest string) string {
	return filepath.Join(a.dir, digest+".ndjson")
}

func (a *workspaceArchive) cleanUnpublished() error {
	// Preserve sealed files outside the manifest. They can represent a failed
	// write or later data after a restore and must remain available for recovery.
	files, err := os.ReadDir(a.dir)
	if err != nil {
		return err
	}
	for _, file := range files {
		if strings.HasPrefix(file.Name(), ".archive-staged-") && file.Type().IsRegular() {
			if err := os.Remove(filepath.Join(a.dir, file.Name())); err != nil {
				return err
			}
		}
	}
	return nil
}

func (a *workspaceArchive) openSegment(digest string) (*os.File, error) {
	path := a.segmentPath(digest)
	expected, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !expected.Mode().IsRegular() || expected.Size() > maxSyncStore {
		return nil, errors.New("invalid workspace archive segment file")
	}
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	actual, err := file.Stat()
	if err != nil || !os.SameFile(expected, actual) {
		file.Close()
		return nil, errors.New("workspace archive segment changed while opening")
	}
	return file, nil
}

func (a *workspaceArchive) load(state workspaceState) error {
	if (state.Group != "" && state.Group != a.permit.Group) || !a.permitValidAgainstState(state) {
		return errors.New("workspace archive permit does not bind the persisted workspace")
	}
	marked, err := archiveFormatMarked(a.dir)
	if err != nil {
		return err
	}
	if marked || state.archiveSigned() {
		digest, err := archiveStateDigest(state)
		if err != nil || !verifyWorkspaceSignature(a.permit.Signer,
			append([]byte(archiveStateDomain), digest...), state.ArchiveProof) {
			return errors.New("workspace archive state signature disagrees with its manifest")
		}
		if !marked {
			if err := a.markFormat(); err != nil {
				return err
			}
		}
	}
	var prevDigest string
	var previousSequence uint64
	for _, segment := range state.Archives {
		if !hexDigest.MatchString(segment.Digest) ||
			!verifyWorkspaceSignature(a.permit.Signer, []byte(archiveSegmentDomain+state.Group+"\x00"+prevDigest+"\x00"+segment.Digest), segment.Signature) {
			return errors.New("invalid workspace archive segment signature or order")
		}
		entries, err := a.readSegment(state.Group, segment.Digest)
		if err != nil {
			return err
		}
		for _, entry := range entries {
			if _, exists := a.index[entry.key]; exists || entry.sequence <= previousSequence || entry.sequence > state.Sequence {
				return errors.New("duplicate workspace archive key or sequence")
			}
			if _, exists := state.Operations[entry.key]; exists {
				return errors.New("workspace operation exists in both archive and live journal")
			}
			if receipt := state.Receipts[entry.key]; receipt != "" && strings.TrimPrefix(receipt, "withdrawn:") != entry.digest {
				return errors.New("workspace archive disagrees with signed receipt")
			}
			a.index[entry.key] = entry
			previousSequence = entry.sequence
		}
		a.order = append(a.order, entries...)
		prevDigest = segment.Digest
	}
	if len(state.Archives) != 0 {
		for _, operation := range state.Operations {
			if operation.Sequence <= previousSequence || operation.Sequence > state.Sequence {
				return errors.New("live workspace operation does not follow archive")
			}
		}
	}
	return nil
}

func archiveFormatMarked(directory string) (bool, error) {
	file, err := os.Lstat(filepath.Join(directory, archiveFormatMarker))
	if errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if !file.Mode().IsRegular() || file.Size() != 0 {
		return false, errors.New("invalid workspace archive format marker")
	}
	return true, nil
}

func (a *workspaceArchive) markFormat() error {
	marked, err := archiveFormatMarked(a.dir)
	if err != nil || marked {
		return err
	}
	file, err := os.OpenFile(filepath.Join(a.dir, archiveFormatMarker), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	if err := errors.Join(file.Sync(), file.Close()); err != nil {
		return err
	}
	return syncParents(a.dir, filepath.Dir(a.dir))
}

func (a *workspaceArchive) permitValidAgainstState(state workspaceState) bool {
	if state.Roster == "" {
		return true
	}
	var roster workspaceRoster
	return json.Unmarshal([]byte(state.Roster), &roster) == nil && !roster.active(a.permit.Signer)
}

func (a *workspaceArchive) readSegment(group, digest string) ([]archiveEntry, error) {
	file, err := a.openSegment(digest)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	hash := sha256.New()
	reader := bufio.NewScanner(io.TeeReader(file, hash))
	reader.Buffer(make([]byte, 4096), maxSyncOperation+2048)
	var entries []archiveEntry
	var offset int64
	for reader.Scan() {
		raw := reader.Bytes()
		entry, err := readArchiveRecord(group, digest, raw, offset)
		if err != nil {
			return nil, err
		}
		entries = append(entries, entry)
		if len(entries) > maxSyncStoredOperations+maxSyncExchangeOperations {
			return nil, errors.New("workspace archive segment has too many entries")
		}
		offset += int64(len(raw) + 1)
	}
	if err := reader.Err(); err != nil {
		return nil, err
	}
	if len(entries) == 0 || hex.EncodeToString(hash.Sum(nil)) != digest {
		return nil, errors.New("workspace archive segment hash or size disagrees with its manifest")
	}
	return entries, nil
}

func readArchiveRecord(group, segment string, raw []byte, offset int64) (archiveEntry, error) {
	var record archiveRecord
	if err := json.Unmarshal(raw, &record); err != nil {
		return archiveEntry{}, err
	}
	op, digest, err := readWorkspaceOperation(group, record.Packet)
	if err != nil || record.Key != op.ID+":"+op.Author || record.Digest != digest || record.Sequence == 0 {
		return archiveEntry{}, errors.New("invalid workspace archive operation")
	}
	return archiveEntry{record.Key, digest, segment, record.Sequence, offset, len(raw)}, nil
}

func (a *workspaceArchive) seal(state *workspaceState, bytes int) ([]archiveEntry, error) {
	if len(state.Operations) < archiveSealItems && bytes < archiveSealBytes {
		return nil, nil
	}
	temp, err := os.CreateTemp(a.dir, ".archive-staged-*")
	if err != nil {
		return nil, err
	}
	defer os.Remove(temp.Name())
	defer temp.Close()
	hash := sha256.New()
	encoder := json.NewEncoder(io.MultiWriter(temp, hash))
	encoder.SetEscapeHTML(false)
	for _, key := range orderedWorkspaceKeys(state.Operations) {
		if err := encoder.Encode(archiveRecord{key, state.Operations[key]}); err != nil {
			return nil, err
		}
	}
	digest := hex.EncodeToString(hash.Sum(nil))
	if err := temp.Sync(); err != nil {
		return nil, err
	}
	if err := temp.Close(); err != nil {
		return nil, err
	}
	if err := publishSnapshot(temp.Name(), a.segmentPath(digest)); err != nil && !errors.Is(err, fs.ErrExist) {
		return nil, err
	}
	entries, err := a.readSegment(state.Group, digest)
	if err != nil {
		return nil, err
	}
	if err := syncParents(a.dir, filepath.Dir(a.dir)); err != nil {
		return nil, err
	}
	previous := ""
	if n := len(state.Archives); n != 0 {
		previous = state.Archives[n-1].Digest
	}
	signature := a.sign(archiveSegmentDomain, []byte(state.Group+"\x00"+previous+"\x00"+digest))
	state.Archives = append(slices.Clone(state.Archives), archiveSegment{digest, signature})
	state.Operations = make(map[string]workspaceStoredOperation)
	return entries, nil
}

func (a *workspaceArchive) packet(entry archiveEntry) (workspacePacket, error) {
	file, err := a.openSegment(entry.segment)
	if err != nil {
		return workspacePacket{}, err
	}
	defer file.Close()
	raw := make([]byte, entry.length)
	if _, err := file.ReadAt(raw, entry.offset); err != nil {
		return workspacePacket{}, err
	}
	var record archiveRecord
	proof, err := readArchiveRecord(a.permit.Group, entry.segment, raw, entry.offset)
	if err != nil || proof != entry || json.Unmarshal(raw, &record) != nil {
		return workspacePacket{}, errors.New("workspace archive operation changed on disk")
	}
	return record.Packet, nil
}

func activeWorkspaceKey(roster workspaceRoster, state workspaceState, key string) bool {
	_, author, _ := strings.Cut(key, ":")
	return state.Receipts[key] == "" && roster.active(author)
}

func (a *workspaceArchive) resolveCursor(request archiveCursor, state workspaceState) (archiveCursor, int, int, error) {
	context := fmt.Sprintf("%x", sha256.Sum256([]byte(state.Roster+"\x00"+state.Base)))
	if request.After > state.Sequence {
		return request, 0, http.StatusPreconditionFailed, errors.New("Workspace archive cursor is ahead of the persisted sequence")
	}
	if request.Context != context {
		if request.Until != 0 {
			return request, 0, http.StatusResetContent, errors.New("Workspace checkpoint changed during archive fetch")
		}
		request.After, request.Previous = 0, ""
	}
	first, _ := slices.BinarySearchFunc(a.order, request.After, func(entry archiveEntry, after uint64) int {
		if entry.sequence > after {
			return 1
		}
		if entry.sequence < after {
			return -1
		}
		return 0
	})
	previous := ""
	if request.After != 0 {
		if first < len(a.order) && a.order[first].sequence == request.After {
			previous = a.order[first].digest
		} else {
			for _, operation := range state.Operations {
				if operation.Sequence == request.After {
					previous = operation.Digest
					break
				}
			}
		}
		if request.Previous == "" || previous != request.Previous {
			return request, 0, http.StatusPreconditionFailed, errors.New("Workspace archive cursor no longer matches persisted sequence")
		}
	}
	if request.Until == 0 {
		request.Until = state.Sequence
	}
	if request.Until < request.After || request.Until > state.Sequence {
		return request, 0, http.StatusPreconditionFailed, errors.New("Workspace archive range no longer exists")
	}
	request.Context = context
	return request, first, http.StatusOK, nil
}

func (a *workspaceArchive) makePage(
	request archiveCursor, state workspaceState, roster workspaceRoster, version workspaceVersion, known []string, response *workspaceResponse,
) (int, error) {
	request, first, status, err := a.resolveCursor(request, state)
	if err != nil {
		return status, err
	}
	page := archivePage{Group: state.Group, Context: request.Context, After: request.After, Until: request.Until,
		Complete: true, Items: []archivePageItem{}, Version: version}
	skipped := make(map[string]bool, len(known))
	for _, key := range known {
		skipped[key] = true
	}
	pageBytes := 0
	add := func(key, digest string, sequence uint64, packet workspacePacket) bool {
		size := len(packet.Operation) + 512
		if pageBytes+size > maxSyncReplyOperationsBytes || len(page.Items) >= maxSyncExchangeOperations {
			page.Complete = false
			return false
		}
		pageBytes += size
		page.Items = append(page.Items, archivePageItem{key, digest, sequence})
		response.Journal = append(response.Journal, key)
		response.Operations = append(response.Operations, packet)
		return true
	}
	for _, entry := range a.order[first:] {
		if entry.sequence <= request.After || skipped[entry.key] || !activeWorkspaceKey(roster, state, entry.key) {
			continue
		}
		if entry.sequence > request.Until {
			break
		}
		packet, err := a.packet(entry)
		if err != nil {
			return http.StatusInternalServerError, err
		}
		if !add(entry.key, entry.digest, entry.sequence, packet) {
			break
		}
	}
	if page.Complete {
		for _, key := range orderedWorkspaceKeys(state.Operations) {
			operation := state.Operations[key]
			if operation.Sequence <= request.After || operation.Sequence > request.Until || skipped[key] || !activeWorkspaceKey(roster, state, key) {
				continue
			}
			if !add(key, operation.Digest, operation.Sequence, operation.Packet) {
				break
			}
		}
	}
	var raw bytes.Buffer
	encoder := json.NewEncoder(&raw)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(page); err != nil {
		return http.StatusInternalServerError, err
	}
	response.Archive = &archivePageProof{a.permit, raw.String(), a.sign(archivePageDomain, raw.Bytes())}
	return http.StatusOK, nil
}

func (a *workspaceArchive) legacyPage(
	state workspaceState, roster workspaceRoster, seen map[string]bool, known []string, response *workspaceResponse,
) (int, error) {
	var totalBytes, pageBytes int
	fitsLegacy := func(key string, bytes int) bool {
		totalBytes += bytes
		response.Journal = append(response.Journal, key)
		return totalBytes <= maxSyncStoredOperationsBytes && len(response.Journal) <= maxSyncStoredOperations
	}
	fitsPage := func(size int) bool {
		if pageBytes+size > maxSyncReplyOperationsBytes || len(response.Operations) >= maxSyncExchangeOperations {
			// Once one packet doesn't fit, preserve the legacy prefix behavior.
			pageBytes = maxSyncReplyOperationsBytes
			return false
		}
		pageBytes += size
		return true
	}
	for _, key := range known {
		seen[key] = true
	}
	upgrade := errors.New("Workspace archive exceeds the legacy reader's limits. Upgrade to continue synchronization.")
	overLimit := func() (int, error) {
		if len(response.Stored) != 0 {
			// An older sender can still place signed edits in durable storage.
			// A null journal carries storage receipts without a partial view.
			response.Journal = nil
			response.Operations = []workspacePacket{}
			return http.StatusOK, nil
		}
		return http.StatusUpgradeRequired, upgrade
	}
	for _, entry := range a.order {
		if !activeWorkspaceKey(roster, state, entry.key) {
			continue
		}
		if !fitsLegacy(entry.key, entry.length) {
			return overLimit()
		}
		if !seen[entry.key] && fitsPage(entry.length+512) {
			packet, err := a.packet(entry)
			if err != nil {
				return http.StatusInternalServerError, err
			}
			response.Operations = append(response.Operations, packet)
		}
	}
	for _, key := range orderedWorkspaceKeys(state.Operations) {
		if !activeWorkspaceKey(roster, state, key) {
			continue
		}
		packet := state.Operations[key].Packet
		if !fitsLegacy(key, len(packet.Operation)) {
			return overLimit()
		}
		if !seen[key] && fitsPage(len(packet.Operation)+512) {
			response.Operations = append(response.Operations, packet)
		}
	}
	return http.StatusOK, nil
}
