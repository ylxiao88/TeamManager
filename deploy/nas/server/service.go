package main

import (
	"bytes"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
)

var backupPath = regexp.MustCompile(`^/backups/([A-Z2-7]{52})/([0-9a-f]{64})\.sqlite3$`)
var recoveryPath = regexp.MustCompile(`^/recovery/([A-Z2-7]{52})(?:/([0-9a-f]{64})\.sqlite3)?$`)

type backupLimits struct {
	uploadBytes, accountBytes, totalBytes int64
	accountCount, totalCount              int
}

func (l backupLimits) valid() bool {
	return l.uploadBytes >= 512 && l.uploadBytes <= gibibyte && l.uploadBytes <= l.accountBytes &&
		l.accountBytes <= l.totalBytes && l.accountCount > 0 && l.accountCount <= l.totalCount
}

type service struct {
	catalog          *releaseCatalog
	accounts         map[string]accountCredentials
	updates, backups string
	limits           backupLimits
	upload           chan struct{}
	workspace        *workspaceSync
}

func newService(accounts map[string]accountCredentials, updates, backups string, limits backupLimits) *service {
	return &service{accounts: accounts, updates: updates, backups: backups, limits: limits, upload: make(chan struct{}, 1)}
}

func (s *service) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "private, no-store")
	path := r.URL.EscapedPath()
	if r.URL.RawQuery != "" {
		http.NotFound(w, r)
		return
	}
	if path == "/healthz" {
		if requireMethod(w, r, http.MethodGet, http.MethodHead) {
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			io.WriteString(w, "ok\n")
		}
		return
	}
	var update string
	switch path {
	case "/updates/release.tmupdate":
		update = "release.tmupdate"
	case "/updates/linux-x86_64/release.tmupdate":
		update = "linux-x86_64/release.tmupdate"
	case "/updates/beta/release.tmupdate", "/updates/beta/linux-x86_64/release.tmupdate":
		if s.catalog != nil {
			update = strings.TrimPrefix(path, "/updates/")
		}
	}
	backup := backupPath.FindStringSubmatch(path)
	recovery := recoveryPath.FindStringSubmatch(path)
	var syncGroup []string
	if s.workspace != nil {
		syncGroup = workspaceSyncPath.FindStringSubmatch(path)
		if syncGroup == nil && s.workspace.archive != nil {
			syncGroup = workspaceArchivePath.FindStringSubmatch(path)
		}
		if group := workspacePresencePath.FindStringSubmatch(path); group != nil {
			if requireMethod(w, r, http.MethodPost) {
				s.workspace.exchangePresence(w, r, group[1])
			}
			return
		}
		if s.workspace.peerFile != "" && path != "/device-challenge" {
			// 只有依赖成员身份的路径才读取名单；稳定版下载等路由不受 peers.json 瞬时报错影响。
			_, basicUser, _ := r.BasicAuth()
			needsMembership := backup != nil || recovery != nil || syncGroup != nil ||
				strings.HasPrefix(update, "beta/") || r.Header.Get("X-TM-Device") != "" || basicUser != ""
			if needsMembership {
				if strings.HasPrefix(update, "beta/") && r.Header.Get("X-TM-Device") == "" {
					http.Error(w, "Beta requires an authenticated workspace device", http.StatusUnauthorized)
					return
				}
				members, err := s.workspace.readMembers()
				if err != nil {
					http.Error(w, "Membership unavailable", 503)
					return
				}
				if id := r.Header.Get("X-TM-Device"); id != "" && !members[id] {
					http.Error(w, "Device authentication failed", 401)
					return
				}
				if user, _, ok := r.BasicAuth(); ok {
					for id := range s.workspace.accounts[user] {
						if !members[id] {
							http.Error(w, "Access revoked", 403)
							return
						}
					}
					if backup != nil && !members[backup[1]] || recovery != nil && !members[recovery[1]] {
						http.Error(w, "Access revoked", 403)
						return
					}
				}
			}
		}
	}
	if s.workspace != nil && s.workspace.deviceAuth != nil {
		if path == "/device-challenge" && requireMethod(w, r, http.MethodGet) {
			s.workspace.deviceAuth.issue(w)
			return
		} else if path == "/device-challenge" {
			return
		}
		if id := r.Header.Get("X-TM-Device"); id != "" {
			account := s.workspace.deviceAccount(id)
			if account != "" && syncGroup != nil && r.Method == http.MethodPost {
				s.workspace.exchange(w, r, account, syncGroup[1])
				return
			}
			if account != "" && update != "" && r.Method == http.MethodGet && s.workspace.allowUpdate(r, id) {
				s.serveUpdate(w, r, update)
				return
			}
			http.Error(w, "Device authentication failed", http.StatusUnauthorized)
			return
		}
	}
	if update == "" && backup == nil && recovery == nil && syncGroup == nil {
		http.NotFound(w, r)
		return
	}
	account, password, parsed := r.BasicAuth()
	digest := sha256.Sum256([]byte(password))
	expected, registered := s.accounts[account]
	if subtle.ConstantTimeCompare(digest[:], expected.digest[:]) != 1 || !parsed || !registered ||
		(expected.loopbackOnly && !isLoopback(r.RemoteAddr)) {
		w.Header().Set("WWW-Authenticate", `Basic realm="TeamManager NAS", charset="UTF-8"`)
		http.Error(w, "Authentication required", http.StatusUnauthorized)
		return
	}
	if syncGroup != nil {
		if requireMethod(w, r, http.MethodPost) {
			s.workspace.exchange(w, r, account, syncGroup[1])
		}
	} else if update != "" {
		if requireMethod(w, r, http.MethodGet, http.MethodHead) {
			s.serveUpdate(w, r, update)
		}
	} else if recovery != nil {
		if !expected.devices[recovery[1]] {
			http.Error(w, "This account cannot recover this device's backups", http.StatusForbidden)
			return
		}
		if requireMethod(w, r, http.MethodGet, http.MethodHead) {
			s.recover(w, r, account, recovery[1], recovery[2])
		}
	} else if requireMethod(w, r, http.MethodPut) {
		if !expected.devices[backup[1]] {
			http.Error(w, "This account cannot upload for the device", http.StatusForbidden)
			return
		}
		s.receiveBackup(w, r, account, backup[1], backup[2])
	}
}

func isLoopback(address string) bool {
	host, _, err := net.SplitHostPort(address)
	return err == nil && net.ParseIP(host).IsLoopback()
}

func requireMethod(w http.ResponseWriter, r *http.Request, allowed ...string) bool {
	for _, method := range allowed {
		if r.Method == method {
			return true
		}
	}
	w.Header().Set("Allow", strings.Join(allowed, ", "))
	http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
	return false
}

func (s *service) serveUpdate(w http.ResponseWriter, r *http.Request, relative string) {
	if s.catalog != nil {
		channel := "stable"
		if strings.HasPrefix(relative, "beta/") {
			channel = "beta"
			relative = strings.TrimPrefix(relative, "beta/")
		}
		pair, err := s.catalog.current(channel)
		if err != nil {
			http.NotFound(w, r)
			return
		}
		pkg := pair.windows
		if relative == "linux-x86_64/release.tmupdate" {
			pkg = pair.linux
		}
		w.Header().Set("ETag", `"`+pkg.hash+`"`)
		w.Header().Set("X-TM-Version", pair.version)
		http.ServeContent(w, r, "release.tmupdate", pkg.modified, bytes.NewReader(pkg.data))
		return
	}
	path := filepath.Join(s.updates, filepath.FromSlash(relative))
	directory, err := os.Lstat(filepath.Dir(path))
	if err != nil || !directory.IsDir() {
		http.NotFound(w, r)
		return
	}
	metadata, err := os.Lstat(path)
	if err != nil || !metadata.Mode().IsRegular() {
		http.NotFound(w, r)
		return
	}
	file, err := os.Open(path)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer file.Close()
	opened, err := file.Stat()
	if err != nil || !os.SameFile(metadata, opened) {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	http.ServeContent(w, r, "release.tmupdate", opened.ModTime(), file)
}

func (s *service) receiveBackup(w http.ResponseWriter, r *http.Request, account, device, digest string) {
	if encoding := r.Header.Get("Content-Encoding"); encoding != "" && !strings.EqualFold(encoding, "identity") {
		http.Error(w, "Backup must use identity encoding", http.StatusUnsupportedMediaType)
		return
	}
	if r.ContentLength < 0 {
		http.Error(w, "Content-Length required", http.StatusLengthRequired)
		return
	}
	if r.ContentLength > s.limits.uploadBytes {
		http.Error(w, "Backup exceeds upload limit", http.StatusRequestEntityTooLarge)
		return
	}
	if r.ContentLength < 512 {
		http.Error(w, "Backup is smaller than a SQLite page", http.StatusBadRequest)
		return
	}
	select {
	case s.upload <- struct{}{}:
		defer func() { <-s.upload }()
	default:
		w.Header().Set("Retry-After", "5")
		http.Error(w, "Upload already in progress", http.StatusServiceUnavailable)
		return
	}
	status, err := s.storeBackup(account, device, digest, r.Body, r.ContentLength)
	if err != nil {
		if status == http.StatusInternalServerError && (errors.Is(err, syscall.ENOSPC) || errors.Is(err, syscall.EDQUOT)) {
			status = http.StatusInsufficientStorage
		}
		if status == http.StatusInternalServerError {
			log.Printf("Backup storage error: %v", err)
			err = errors.New("Backup storage error")
		} else if status == http.StatusInsufficientStorage {
			err = errors.New("Backup storage limit reached")
		}
		http.Error(w, err.Error(), status)
		return
	}
	w.WriteHeader(status)
}

func (s *service) storeBackup(account, device, digest string, body io.Reader, size int64) (int, error) {
	accountDir := filepath.Join(s.backups, account)
	directory := filepath.Join(accountDir, device)
	path := filepath.Join(directory, digest+".sqlite3")
	if metadata, err := os.Lstat(path); err == nil {
		if !metadata.Mode().IsRegular() || metadata.Size() != size {
			return http.StatusConflict, errors.New("Existing snapshot cannot be replaced")
		}
		for _, parent := range []string{accountDir, directory} {
			if err := verifyDirectory(parent); err != nil {
				return http.StatusInternalServerError, err
			}
		}
		if status, err := streamSnapshot(io.Discard, body, size, digest); err != nil {
			return status, err
		}
		existing, err := os.Open(path)
		if err != nil {
			return http.StatusInternalServerError, err
		}
		defer existing.Close()
		if _, err := streamSnapshot(io.Discard, existing, size, digest); err != nil {
			return http.StatusConflict, errors.New("Existing snapshot does not match its digest")
		}
		if err := syncParents(directory, accountDir, s.backups); err != nil {
			return http.StatusInternalServerError, err
		}
		return http.StatusNoContent, nil
	} else if !errors.Is(err, fs.ErrNotExist) {
		return http.StatusInternalServerError, err
	}
	if available, err := s.hasBackupCapacity(account, size); err != nil {
		return http.StatusInternalServerError, err
	} else if !available {
		return http.StatusInsufficientStorage, errors.New("quota reached")
	}
	staged, err := os.CreateTemp(s.backups, ".upload-*")
	if err != nil {
		return http.StatusInternalServerError, err
	}
	defer os.Remove(staged.Name())
	defer staged.Close()
	if status, err := streamSnapshot(staged, body, size, digest); err != nil {
		return status, err
	}
	if err := staged.Sync(); err != nil {
		return http.StatusInternalServerError, err
	}
	if err := staged.Close(); err != nil {
		return http.StatusInternalServerError, err
	}
	for _, parent := range []string{accountDir, directory} {
		if err := os.Mkdir(parent, 0700); err != nil && !errors.Is(err, fs.ErrExist) {
			return http.StatusInternalServerError, err
		}
		if err := verifyDirectory(parent); err != nil {
			return http.StatusInternalServerError, err
		}
	}
	if err := publishSnapshot(staged.Name(), path); errors.Is(err, fs.ErrExist) {
		return http.StatusConflict, errors.New("Existing snapshot cannot be replaced")
	} else if err != nil {
		return http.StatusInternalServerError, err
	}
	if err := syncParents(directory, accountDir, s.backups); err != nil {
		return http.StatusInternalServerError, err
	}
	return http.StatusCreated, nil
}

func streamSnapshot(output io.Writer, body io.Reader, size int64, digest string) (int, error) {
	var header [100]byte
	if _, err := io.ReadFull(body, header[:]); err != nil {
		return http.StatusBadRequest, errors.New("Backup body ended early")
	}
	if !standaloneSQLite(header, size) {
		return http.StatusUnprocessableEntity, errors.New("Expected a standalone SQLite snapshot")
	}
	checksum := sha256.New()
	destination := io.MultiWriter(output, checksum)
	if _, err := destination.Write(header[:]); err != nil {
		return http.StatusInternalServerError, err
	}
	limiter := &io.LimitedReader{R: body, N: size - int64(len(header))}
	if _, err := io.Copy(destination, limiter); errors.Is(err, io.ErrUnexpectedEOF) {
		return http.StatusBadRequest, errors.New("Backup body ended early")
	} else if err != nil {
		return http.StatusInternalServerError, err
	}
	if limiter.N != 0 {
		return http.StatusBadRequest, errors.New("Backup body ended early")
	}
	if hex.EncodeToString(checksum.Sum(nil)) != digest {
		return http.StatusUnprocessableEntity, errors.New("Backup SHA-256 does not match its name")
	}
	return 0, nil
}

func standaloneSQLite(h [100]byte, size int64) bool {
	pageSize := int64(binary.BigEndian.Uint16(h[16:18]))
	if pageSize == 1 {
		pageSize = 65536
	}
	if !bytes.Equal(h[:16], []byte("SQLite format 3\x00")) || h[18] != 1 || h[19] != 1 ||
		pageSize < 512 || pageSize > 65536 || pageSize&(pageSize-1) != 0 || size%pageSize != 0 {
		return false
	}
	pages := int64(binary.BigEndian.Uint32(h[28:32]))
	schema := binary.BigEndian.Uint32(h[44:48])
	return h[21] == 64 && h[22] == 32 && h[23] == 32 && pages == size/pageSize && 1 <= schema && schema <= 4
}

func verifyDirectory(path string) error {
	directory, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if !directory.IsDir() {
		return fmt.Errorf("expected a backup directory at %q", path)
	}
	return nil
}

func syncParents(paths ...string) error {
	for _, path := range paths {
		if err := syncDirectory(path); err != nil {
			return err
		}
	}
	return nil
}

func (s *service) hasBackupCapacity(account string, size int64) (bool, error) {
	var accountBytes, totalBytes int64
	var accountCount, totalCount int
	accountPrefix := filepath.Join(s.backups, account) + string(filepath.Separator)
	err := filepath.WalkDir(s.backups, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if !entry.Type().IsRegular() || !strings.HasSuffix(entry.Name(), ".sqlite3") {
			return nil
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		totalBytes += info.Size()
		totalCount++
		if strings.HasPrefix(path, accountPrefix) {
			accountBytes += info.Size()
			accountCount++
		}
		return nil
	})
	return err == nil && size <= s.limits.accountBytes-accountBytes && size <= s.limits.totalBytes-totalBytes &&
		accountCount < s.limits.accountCount && totalCount < s.limits.totalCount, err
}

func clearIncompleteUploads(root string) error {
	return filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
		if err == nil && entry.Type().IsRegular() && strings.HasPrefix(entry.Name(), ".upload-") {
			return os.Remove(path)
		}
		return err
	})
}
