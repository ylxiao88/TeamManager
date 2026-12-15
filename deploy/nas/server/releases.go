package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

func smallFile(path string, max int64) ([]byte, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() > max {
		return nil, errors.New("invalid file type or size")
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || !os.SameFile(st, info) {
		return nil, errors.New("file replaced while opening")
	}
	b, err := io.ReadAll(io.LimitReader(f, max+1))
	if err != nil || int64(len(b)) != info.Size() {
		return nil, errors.New("incomplete file")
	}
	return b, nil
}
func decodeStrict(raw []byte, v any) error {
	d := json.NewDecoder(bytes.NewReader(raw))
	d.DisallowUnknownFields()
	if err := d.Decode(v); err != nil {
		return err
	}
	if d.Decode(new(any)) != io.EOF {
		return errors.New("unexpected trailing data")
	}
	return nil
}
func (s *workspaceSync) readMembers() (map[string]bool, error) {
	s.membersMu.Lock()
	defer s.membersMu.Unlock()
	if info, err := os.Stat(s.peerFile); err == nil &&
		s.membersList != nil && s.membersInfo != nil &&
		info.ModTime().Equal(s.membersInfo.ModTime()) && info.Size() == s.membersInfo.Size() {
		return s.membersList, nil
	}
	data, err := smallFile(s.peerFile, 65536)
	if err != nil {
		data, err = smallFile(s.peerFile, 65536)
	}
	if err != nil {
		return nil, err
	}
	var peers []struct {
		ID        string           `json:"device_id"`
		Addresses []netip.AddrPort `json:"addresses"`
	}
	if err := decodeStrict(data, &peers); err != nil {
		return nil, err
	}
	ids := map[string]bool{}
	for _, peer := range peers {
		if !validDeviceID(peer.ID) || ids[peer.ID] || len(peer.Addresses) > 8 {
			return nil, errors.New("invalid member")
		}
		for _, a := range peer.Addresses {
			if !a.IsValid() || a.Port() == 0 || a.Addr().Zone() != "" || a.Addr().Is4In6() || !a.Addr().IsGlobalUnicast() {
				return nil, errors.New("invalid member address")
			}
		}
		ids[peer.ID] = true
	}
	if !ids[s.admin] || len(ids) > 64 {
		return nil, errors.New("invalid membership or missing administrator")
	}
	if info, err := os.Stat(s.peerFile); err == nil {
		s.membersInfo = info
	}
	s.membersList = ids
	return ids, nil
}

type releaseCatalog struct {
	root   string
	key    ed25519.PublicKey
	mu     sync.Mutex
	active map[string]*releasePair
}
type releaseRecord struct {
	Version string `json:"version"`
	Windows string `json:"windows"`
	Linux   string `json:"linux"`
}
type checkedPackage struct {
	data     []byte
	hash     string
	modified time.Time
}
type releasePair struct {
	version        string
	windows, linux checkedPackage
	record         releaseRecord
}

var versionPattern = regexp.MustCompile(`^(0|[1-9][0-9]{0,18})\.(0|[1-9][0-9]{0,18})\.(0|[1-9][0-9]{0,18})$`)

// compareVersions 按数值比较三段版本号，返回 -1/0/1。
func compareVersions(a, b string) int {
	pa := strings.Split(a, ".")
	pb := strings.Split(b, ".")
	for i := 0; i < 3; i++ {
		na, _ := strconv.ParseUint(pa[i], 10, 64)
		nb, _ := strconv.ParseUint(pb[i], 10, 64)
		if na != nb {
			if na < nb {
				return -1
			}
			return 1
		}
	}
	return 0
}

func newCatalog(root, key string) (*releaseCatalog, error) {
	k, err := deviceEncoding.DecodeString(key)
	if err != nil || len(k) != 32 || deviceEncoding.EncodeToString(k) != key {
		return nil, errors.New("invalid pinned publisher")
	}
	return &releaseCatalog{root: root, key: k, active: make(map[string]*releasePair)}, nil
}
func checkPackage(path, version, platform, channel string, key ed25519.PublicKey) (checkedPackage, error) {
	var empty checkedPackage
	raw, err := smallFile(path, (100<<20)+8196)
	if err != nil {
		return empty, err
	}
	if len(raw) < 5 {
		return empty, errors.New("truncated envelope")
	}
	n := int(binary.BigEndian.Uint32(raw[:4]))
	if n < 2 || n > 8192 || n+4 >= len(raw) {
		return empty, errors.New("invalid header length")
	}
	var m struct {
		Version, Platform, Digest string
		Size                      int
		Signature                 []byte
	}
	if err := decodeStrict(raw[4:4+n], &m); err != nil {
		return empty, err
	}
	data := raw[4+n:]
	if m.Version != version || !versionPattern.MatchString(version) || m.Platform != platform || m.Size != len(data) || m.Size > 100<<20 || m.Digest != fmt.Sprintf("%x", sha256.Sum256(data)) {
		return empty, errors.New("release content or metadata mismatch")
	}
	domain := "teammanager/nsis-release/1"
	if platform == "linux-x86_64" {
		domain = "teammanager/deb-release/1"
	}
	if channel == "beta" {
		domain += "/beta"
	}
	msg := fmt.Sprintf("%s\n%s\n%s\n%d\n%s", domain, version, platform, m.Size, m.Digest)
	if !ed25519.Verify(key, []byte(msg), m.Signature) {
		return empty, errors.New("invalid publisher signature")
	}
	return checkedPackage{raw, fmt.Sprintf("%x", sha256.Sum256(raw)), time.Time{}}, nil
}
func (c *releaseCatalog) load(dir, version, channel string) (*releasePair, error) {
	for _, d := range []string{dir, filepath.Join(dir, "linux-x86_64")} {
		if err := verifyDirectory(d); err != nil {
			return nil, err
		}
	}
	w, err := checkPackage(filepath.Join(dir, "release.tmupdate"), version, "windows-x86_64", channel, c.key)
	if err != nil {
		return nil, err
	}
	l, err := checkPackage(filepath.Join(dir, "linux-x86_64", "release.tmupdate"), version, "linux-x86_64", channel, c.key)
	if err != nil {
		return nil, err
	}
	return &releasePair{version, w, l, releaseRecord{version, w.hash, l.hash}}, nil
}
func (c *releaseCatalog) current(channel string) (*releasePair, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	prior := c.active[channel]
	var rec releaseRecord
	raw, err := smallFile(filepath.Join(c.root, channel+".json"), 1024)
	if err == nil {
		err = decodeStrict(raw, &rec)
	}
	if err == nil && !versionPattern.MatchString(rec.Version) {
		err = errors.New("invalid release version")
	}
	if err == nil && prior != nil && prior.record == rec {
		return prior, nil
	}
	if err == nil {
		var next *releasePair
		next, err = c.load(filepath.Join(c.root, "history", channel, rec.Version), rec.Version, channel)
		if err == nil && next.record != rec {
			err = errors.New("release checksum mismatch")
		}
		if err == nil {
			c.active[channel] = next
			return next, nil
		}
	}
	if prior != nil {
		log.Printf("Rejected %s update; retaining %s", channel, prior.version)
		return prior, nil
	}
	return nil, err
}

func publishRelease(args []string) error {
	flags := flag.NewFlagSet("publish", flag.ContinueOnError)
	root := flags.String("root", "", "mounted updates directory")
	key := flags.String("publisher", "", "pinned release public key")
	version := flags.String("version", "", "numeric version")
	channel := flags.String("channel", "stable", "stable or beta")
	source := flags.String("source", "", "signed package directory")
	rollback := flags.Bool("rollback", false, "reactivate an existing verified pair")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if *root == "" || (*channel != "stable" && *channel != "beta") || !versionPattern.MatchString(*version) || (*source == "") == (!*rollback) || flags.NArg() != 0 {
		return errors.New("require root, channel, version and either source or rollback")
	}
	c, err := newCatalog(*root, strings.TrimSpace(*key))
	if err != nil {
		return err
	}
	base := filepath.Join(*root, "history", *channel)
	if err := os.MkdirAll(base, 0700); err != nil {
		return err
	}
	dest := filepath.Join(base, *version)
	if !*rollback {
		if active, err := c.current(*channel); err == nil && compareVersions(*version, active.version) < 0 {
			return fmt.Errorf("version %s is older than the active %s; pass --rollback to reactivate it", *version, active.version)
		}
		pair, err := c.load(*source, *version, *channel)
		if err != nil {
			return err
		}
		temp, err := os.MkdirTemp(base, ".upload-")
		if err != nil {
			return err
		}
		defer os.RemoveAll(temp)
		if err = os.Mkdir(filepath.Join(temp, "linux-x86_64"), 0700); err != nil {
			return err
		}
		for name, pkg := range map[string]checkedPackage{"release.tmupdate": pair.windows, "linux-x86_64/release.tmupdate": pair.linux} {
			if err = writeNew(filepath.Join(temp, name), pkg.data, 0600); err != nil {
				return err
			}
		}
		checked, err := c.load(temp, *version, *channel)
		if err != nil {
			return err
		}
		if checked.record != pair.record {
			return errors.New("staging verification failed")
		}
		if existing, err := c.load(dest, *version, *channel); err == nil {
			if existing.record != pair.record {
				return errors.New("version already exists with different bytes")
			}
		} else if err = os.Rename(temp, dest); err != nil {
			return err
		}
		if err = syncDirectory(base); err != nil {
			return err
		}
	}
	pair, err := c.load(dest, *version, *channel)
	if err != nil {
		return err
	}
	data, _ := json.Marshal(pair.record)
	f, err := os.CreateTemp(*root, ".pending-")
	if err != nil {
		return err
	}
	name := f.Name()
	defer os.Remove(name)
	if _, err = f.Write(data); err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	if err = replaceWorkspaceState(name, filepath.Join(*root, *channel+".json")); err != nil {
		return err
	}
	if err = syncDirectory(*root); err != nil {
		return err
	}
	active, err := c.current(*channel)
	if err != nil {
		return err
	}
	if active.record != pair.record {
		return errors.New("publication changed concurrently")
	}
	fmt.Printf("Verified %s %s Windows=%s Ubuntu=%s\n", *channel, *version, pair.windows.hash, pair.linux.hash)
	return nil
}
