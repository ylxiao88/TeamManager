package main

import (
	"bytes"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

func smoke(args []string) error {
	flags := flag.NewFlagSet("smoke", flag.ContinueOnError)
	address := flags.String("url", "", "HTTPS origin of NAS service")
	ca := flags.String("ca-file", "", "local NAS CA certificate")
	account := flags.String("account", "", "NAS account ID")
	passwordFile := flags.String("password-file", "", "private account password file")
	updateFile := flags.String("update-file", "", "known signed update file on this host")
	platform := flags.String("platform", "windows", "update route platform: windows or linux-x86_64")
	snapshot := flags.String("snapshot", "", "standalone SQLite snapshot on this host to upload")
	device := flags.String("device", "", "device ID allowed by the NAS account")
	backupRoot := flags.String("backup-root", "", "optional backup volume on the same host for durable byte verification")
	requireExisting := flags.Bool("require-existing", false, "require the snapshot to be present before either upload")
	if err := flags.Parse(args); err != nil {
		return err
	}
	origin, err := url.Parse(*address)
	if err != nil || origin.Scheme != "https" || origin.Host == "" || origin.User != nil || origin.RawQuery != "" || origin.Fragment != "" ||
		(origin.Path != "" && origin.Path != "/") || flags.NArg() != 0 || !accountName.MatchString(*account) || *passwordFile == "" ||
		(*updateFile == "" && *snapshot == "") || ((*backupRoot != "" || *requireExisting) && *snapshot == "") ||
		(*requireExisting && *backupRoot == "") ||
		(*snapshot != "" && !validDeviceID(*device)) {
		return errors.New("HTTPS origin, account, password-file, and update-file or snapshot with device are required")
	}
	baseURL := strings.TrimSuffix(origin.String(), "/")
	password, err := os.ReadFile(*passwordFile)
	if err != nil {
		return err
	}
	secret := strings.TrimSpace(string(password))
	if secret == "" {
		return errors.New("empty password file")
	}
	configuration := &tls.Config{MinVersion: tls.VersionTLS12}
	if *ca != "" {
		pem, err := os.ReadFile(*ca)
		if err != nil {
			return err
		}
		configuration.RootCAs = x509.NewCertPool()
		if !configuration.RootCAs.AppendCertsFromPEM(pem) {
			return errors.New("invalid CA file")
		}
	}
	transport := &http.Transport{TLSClientConfig: configuration}
	defer transport.CloseIdleConnections()
	client := &http.Client{
		Timeout:       21 * time.Minute,
		Transport:     transport,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	send := func(method, path string, body io.Reader, size int64, auth bool, offset string) (*http.Response, error) {
		request, err := http.NewRequest(method, baseURL+path, body)
		if err != nil {
			return nil, err
		}
		request.ContentLength = size
		if auth {
			request.SetBasicAuth(*account, secret)
		}
		if offset != "" {
			request.Header.Set("Range", offset)
		}
		return client.Do(request)
	}
	response, err := send(http.MethodGet, "/healthz", nil, 0, false, "")
	if err != nil {
		return err
	}
	status := response.StatusCode
	health, err := io.ReadAll(io.LimitReader(response.Body, 4))
	response.Body.Close()
	if err != nil || status != 200 || string(health) != "ok\n" {
		return fmt.Errorf("HTTPS health verification failed with status %d", status)
	}
	fmt.Println("HTTPS health passed")
	if *updateFile != "" {
		route := "/updates/release.tmupdate"
		switch *platform {
		case "linux-x86_64":
			route = "/updates/linux-x86_64/release.tmupdate"
		case "windows":
		default:
			return errors.New("unsupported update platform")
		}
		expected, err := os.Open(*updateFile)
		if err != nil {
			return err
		}
		defer expected.Close()
		digest, size, err := fileDigest(expected)
		if err != nil || size == 0 {
			return errors.New("cannot hash a nonempty expected update")
		}
		unauthorized, err := send(http.MethodGet, route, nil, 0, false, "")
		if err != nil {
			return err
		}
		unauthorized.Body.Close()
		if unauthorized.StatusCode != http.StatusUnauthorized {
			return fmt.Errorf("unauthenticated update returned %d", unauthorized.StatusCode)
		}
		full, err := send(http.MethodGet, route, nil, 0, true, "")
		if err != nil {
			return err
		}
		actual, actualSize, err := fileDigest(io.LimitReader(full.Body, size+1))
		full.Body.Close()
		if err != nil || full.StatusCode != http.StatusOK || actualSize != size || actual != digest {
			return fmt.Errorf("authenticated update bytes or status mismatch (%d)", full.StatusCode)
		}
		length := min(size, 64)
		offset := fmt.Sprintf("bytes=0-%d", length-1)
		partial, err := send(http.MethodGet, route, nil, 0, true, offset)
		if err != nil {
			return err
		}
		remote, err := io.ReadAll(io.LimitReader(partial.Body, length+1))
		partial.Body.Close()
		local := make([]byte, length)
		_, readErr := expected.ReadAt(local, 0)
		if err != nil || readErr != nil || partial.StatusCode != http.StatusPartialContent || !bytes.Equal(local, remote) ||
			partial.Header.Get("Content-Range") != fmt.Sprintf("bytes 0-%d/%d", length-1, size) {
			return fmt.Errorf("authenticated update range verification failed (%d)", partial.StatusCode)
		}
		fmt.Printf("Authenticated raw update and byte range passed, SHA-256 %s\n", digest)
	}
	if *snapshot != "" {
		file, err := os.Open(*snapshot)
		if err != nil {
			return err
		}
		digest, size, err := fileDigest(file)
		file.Close()
		if err != nil || size < 512 || size > gibibyte {
			return errors.New("cannot hash input SQLite snapshot of permitted size")
		}
		name := digest + ".sqlite3"
		route := "/backups/" + *device + "/" + name
		storedPath := filepath.Join(*backupRoot, *account, *device, name)
		if *requireExisting {
			if err := verifyStoredSnapshot(storedPath, size, digest); err != nil {
				return fmt.Errorf("pre-existing snapshot verification: %w", err)
			}
			fmt.Println("Existing snapshot verified before retry")
		}
		for attempt := 0; attempt < 2; attempt++ {
			input, err := os.Open(*snapshot)
			if err != nil {
				return err
			}
			result, err := send(http.MethodPut, route, input, size, true, "")
			input.Close()
			if err != nil {
				return err
			}
			result.Body.Close()
			if result.StatusCode != 204 && (*requireExisting || attempt != 0 || result.StatusCode != 201) {
				return fmt.Errorf("backup PUT %d returned %d", attempt+1, result.StatusCode)
			}
			fmt.Printf("Authenticated backup PUT %d returned %d\n", attempt+1, result.StatusCode)
		}
		if *backupRoot != "" {
			if err := verifyStoredSnapshot(storedPath, size, digest); err != nil {
				return fmt.Errorf("persisted snapshot verification: %w", err)
			}
			fmt.Println("Persisted snapshot length, SHA-256 and SQLite header passed")
		}
		recovery := "/recovery/" + *device + "/" + name
		restored, err := send(http.MethodGet, recovery, nil, 0, true, "")
		if err != nil {
			return err
		}
		if restored.StatusCode != http.StatusOK || restored.ContentLength != size {
			restored.Body.Close()
			return fmt.Errorf("snapshot recovery returned %d or modified length", restored.StatusCode)
		}
		_, verify := streamSnapshot(io.Discard, restored.Body, size, digest)
		restored.Body.Close()
		if verify != nil {
			return fmt.Errorf("recovered snapshot verification: %w", verify)
		}
		fmt.Println("HTTPS snapshot recovery length, SHA-256 and SQLite header passed")
		fmt.Printf("Backup location %s/%s/%s\n", *account, *device, name)
	}
	return nil
}

func verifyStoredSnapshot(path string, size int64, digest string) error {
	stored, err := os.Open(path)
	if err != nil {
		return err
	}
	defer stored.Close()
	info, err := stored.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() != size {
		return errors.New("persisted snapshot length or type mismatch")
	}
	_, err = streamSnapshot(io.Discard, stored, size, digest)
	return err
}

func fileDigest(source io.Reader) (string, int64, error) {
	hash := sha256.New()
	size, err := io.Copy(hash, source)
	return hex.EncodeToString(hash.Sum(nil)), size, err
}
