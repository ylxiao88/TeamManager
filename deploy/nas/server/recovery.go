package main

import (
	"encoding/json"
	"errors"
	"io/fs"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

var snapshotFilename = regexp.MustCompile(`^[0-9a-f]{64}\.sqlite3$`)

type backupVersion struct {
	SHA256    string    `json:"sha256"`
	Size      int64     `json:"size"`
	CreatedAt time.Time `json:"created_at"`
}

func (s *service) recover(w http.ResponseWriter, r *http.Request, account, device, digest string) {
	accountDir := filepath.Join(s.backups, account)
	deviceDir := filepath.Join(accountDir, device)
	for _, directory := range []string{accountDir, deviceDir} {
		if err := verifyDirectory(directory); err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				if digest == "" {
					writeVersions(w, []backupVersion{})
				} else {
					http.NotFound(w, r)
				}
				return
			}
			recoveryError(w, err)
			return
		}
	}
	if digest != "" {
		serveSnapshot(w, r, deviceDir, digest)
		return
	}
	entries, err := os.ReadDir(deviceDir)
	if err != nil {
		recoveryError(w, err)
		return
	}
	versions := make([]backupVersion, 0, len(entries))
	for _, entry := range entries {
		if !entry.Type().IsRegular() || !snapshotFilename.MatchString(entry.Name()) {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			recoveryError(w, err)
			return
		}
		versions = append(versions, backupVersion{
			SHA256: strings.TrimSuffix(entry.Name(), ".sqlite3"),
			Size:   info.Size(), CreatedAt: info.ModTime().UTC(),
		})
	}
	sort.SliceStable(versions, func(i, j int) bool {
		return versions[i].CreatedAt.After(versions[j].CreatedAt)
	})
	writeVersions(w, versions)
}

func writeVersions(w http.ResponseWriter, versions []backupVersion) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(versions)
}

func serveSnapshot(w http.ResponseWriter, r *http.Request, directory, digest string) {
	name := digest + ".sqlite3"
	path := filepath.Join(directory, name)
	metadata, err := os.Lstat(path)
	if err != nil || !metadata.Mode().IsRegular() {
		http.NotFound(w, r)
		return
	}
	file, err := os.Open(path)
	if err != nil {
		recoveryError(w, err)
		return
	}
	defer file.Close()
	opened, err := file.Stat()
	if err != nil || !os.SameFile(metadata, opened) {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("ETag", `"`+digest+`"`)
	http.ServeContent(w, r, name, opened.ModTime(), file)
}

func recoveryError(w http.ResponseWriter, err error) {
	log.Printf("Recovery storage error: %v", err)
	http.Error(w, "Backup storage error", http.StatusInternalServerError)
}
