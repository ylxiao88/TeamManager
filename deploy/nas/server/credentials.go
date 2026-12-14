package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base32"
	"encoding/base64"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"flag"
	"fmt"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

var accountName = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)
var dnsLabel = regexp.MustCompile(`^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$`)
var deviceEncoding = base32.StdEncoding.WithPadding(base32.NoPadding)

type accountCredentials struct {
	digest       [sha256.Size]byte
	devices      map[string]bool
	loopbackOnly bool
}

func validDeviceID(device string) bool {
	decoded, err := deviceEncoding.DecodeString(device)
	return err == nil && len(decoded) == 32 && deviceEncoding.EncodeToString(decoded) == device
}

func loadAccounts(directory string) (map[string]accountCredentials, error) {
	files, err := os.ReadDir(directory)
	if err != nil {
		return nil, fmt.Errorf("read configured account directory: %w", err)
	}
	accounts := make(map[string]accountCredentials)
	for _, file := range files {
		name, match := strings.CutSuffix(file.Name(), ".sha256")
		if !match {
			continue
		}
		if !accountName.MatchString(name) || !file.Type().IsRegular() {
			return nil, errors.New("invalid account file name or type")
		}
		content, err := os.ReadFile(filepath.Join(directory, file.Name()))
		if err != nil {
			return nil, fmt.Errorf("read account digest: %w", err)
		}
		lines := strings.Fields(string(content))
		account := accountCredentials{devices: make(map[string]bool)}
		if len(lines) == 0 || len(lines[0]) != hex.EncodedLen(len(account.digest)) {
			return nil, errors.New("invalid account digest file")
		}
		if _, err := hex.Decode(account.digest[:], []byte(lines[0])); err != nil {
			return nil, errors.New("invalid account digest file")
		}
		for _, device := range lines[1:] {
			if device == "@loopback" {
				account.loopbackOnly = true
				continue
			}
			if !validDeviceID(device) {
				return nil, errors.New("invalid device ID in account file")
			}
			account.devices[device] = true
		}
		accounts[name] = account
	}
	if len(accounts) == 0 {
		return nil, errors.New("no NAS accounts configured")
	}
	return accounts, nil
}

func newAccount(args []string) error {
	flags := flag.NewFlagSet("new-account", flag.ContinueOnError)
	secrets := flags.String("secrets", "/secrets", "existing secret directory")
	name := flags.String("account", "", "new lower-case account ID")
	password := flags.String("password-file", "", "new private password export file")
	devices := flags.String("devices", "", "comma-separated device IDs allowed to upload backups")
	localOnly := flags.Bool("local-only", false, "only authenticate this account from the service loopback interface")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("unexpected new-account arguments")
	}
	return createAccount(*secrets, *name, *password, *devices, *localOnly)
}

func createAccount(secrets, name, passwordPath, deviceList string, loopbackOnly bool) error {
	if !accountName.MatchString(name) || passwordPath == "" {
		return errors.New("an account ID (1–64 lower-case ASCII letters, digits, dashes or underscores) and a new password file are required")
	}
	var devices []string
	if deviceList != "" {
		for _, raw := range strings.Split(deviceList, ",") {
			device := strings.TrimSpace(raw)
			if !validDeviceID(device) {
				return errors.New("invalid device ID in --devices")
			}
			devices = append(devices, device)
		}
	}
	accountDir := filepath.Join(secrets, "accounts")
	if err := verifyDirectory(accountDir); err != nil {
		return fmt.Errorf("check account directory: %w", err)
	}
	privateDir, err := filepath.EvalSymlinks(filepath.Dir(passwordPath))
	if err != nil {
		return fmt.Errorf("check private password export directory: %w", err)
	}
	serviceDir, err := filepath.EvalSymlinks(secrets)
	if err != nil {
		return fmt.Errorf("check secrets directory: %w", err)
	}
	privateDir, err = filepath.Abs(privateDir)
	if err != nil {
		return err
	}
	serviceDir, err = filepath.Abs(serviceDir)
	if err != nil {
		return err
	}
	rel, err := filepath.Rel(serviceDir, privateDir)
	if err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return errors.New("password export must be outside the service secrets directory")
	}
	var entropy [32]byte
	if _, err := rand.Read(entropy[:]); err != nil {
		return err
	}
	password := base64.RawURLEncoding.EncodeToString(entropy[:])
	digest := sha256.Sum256([]byte(password))
	if err := writeNew(passwordPath, []byte(password+"\n"), 0600); err != nil {
		return fmt.Errorf("write private password export: %w", err)
	}
	path := filepath.Join(accountDir, name+".sha256")
	lines := append([]string{hex.EncodeToString(digest[:])}, devices...)
	if loopbackOnly {
		lines = append(lines, "@loopback")
	}
	if err := writeNew(path, []byte(strings.Join(lines, "\n")+"\n"), 0600); err != nil {
		os.Remove(passwordPath)
		return fmt.Errorf("add account digest: %w", err)
	}
	return nil
}

func writeNew(path string, data []byte, mode os.FileMode) error {
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
	if err != nil {
		return err
	}
	if _, err = file.Write(data); err == nil {
		err = file.Sync()
	}
	closeErr := file.Close()
	if err == nil {
		err = closeErr
	}
	if err != nil {
		os.Remove(path)
	}
	return err
}

func initialize(args []string) error {
	flags := flag.NewFlagSet("init", flag.ContinueOnError)
	secrets := flags.String("secrets", "/secrets", "new secret directory")
	hosts := flags.String("host", "", "comma-separated NAS DNS names or IP addresses")
	name := flags.String("account", "", "initial lower-case account ID")
	password := flags.String("password-file", "", "new private password export file")
	devices := flags.String("devices", "", "comma-separated device IDs allowed to upload backups")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() != 0 || !accountName.MatchString(*name) || *password == "" {
		return errors.New("host, account and password-file are required")
	}
	cert, key, ca, err := createCertificate(strings.Split(*hosts, ","))
	if err != nil {
		return err
	}
	if err := os.Mkdir(*secrets, 0700); err != nil {
		return fmt.Errorf("create new secrets directory: %w", err)
	}
	cancel := true
	defer func() {
		if cancel {
			os.RemoveAll(*secrets)
		}
	}()
	if err := os.Mkdir(filepath.Join(*secrets, "accounts"), 0700); err != nil {
		return err
	}
	for _, output := range []struct {
		name string
		data []byte
	}{
		{"tls.crt", cert}, {"tls.key", key}, {"ca.crt", ca},
	} {
		if err := writeNew(filepath.Join(*secrets, output.name), output.data, 0600); err != nil {
			return err
		}
	}
	if err := createAccount(*secrets, *name, *password, *devices, false); err != nil {
		return err
	}
	cancel = false
	return nil
}

func createCertificate(hosts []string) (certificate, key, ca []byte, err error) {
	var ips []net.IP
	var dns []string
	for _, raw := range hosts {
		host := strings.TrimSpace(raw)
		if ip := net.ParseIP(host); ip != nil {
			ips = append(ips, ip)
			continue
		}
		if len(host) > 253 {
			return nil, nil, nil, errors.New("invalid NAS certificate host")
		}
		for _, label := range strings.Split(host, ".") {
			if !dnsLabel.MatchString(label) {
				return nil, nil, nil, errors.New("invalid NAS certificate host")
			}
		}
		dns = append(dns, host)
	}
	if len(ips)+len(dns) == 0 {
		return nil, nil, nil, errors.New("at least one NAS certificate host is required")
	}
	now := time.Now()
	root, err := certificateTemplate(now, "TeamManager NAS Local CA")
	if err != nil {
		return nil, nil, nil, err
	}
	root.IsCA = true
	root.MaxPathLenZero = true
	root.KeyUsage = x509.KeyUsageCertSign
	rootKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, nil, nil, err
	}
	rootCertificate, err := x509.CreateCertificate(rand.Reader, root, root, &rootKey.PublicKey, rootKey)
	if err != nil {
		return nil, nil, nil, err
	}
	leaf, err := certificateTemplate(now, "TeamManager NAS")
	if err != nil {
		return nil, nil, nil, err
	}
	leaf.DNSNames = dns
	leaf.IPAddresses = ips
	leaf.KeyUsage = x509.KeyUsageDigitalSignature
	leaf.ExtKeyUsage = []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}
	leafKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, nil, nil, err
	}
	leafCertificate, err := x509.CreateCertificate(rand.Reader, leaf, root, &leafKey.PublicKey, rootKey)
	if err != nil {
		return nil, nil, nil, err
	}
	leafPrivate, err := x509.MarshalPKCS8PrivateKey(leafKey)
	if err != nil {
		return nil, nil, nil, err
	}
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: leafCertificate}),
		pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: leafPrivate}),
		pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: rootCertificate}), nil
}

func certificateTemplate(now time.Time, name string) (*x509.Certificate, error) {
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	if err != nil {
		return nil, err
	}
	serial.Add(serial, big.NewInt(1))
	return &x509.Certificate{
		SerialNumber:          serial,
		Subject:               pkix.Name{CommonName: name},
		NotBefore:             now.Add(-5 * time.Minute),
		NotAfter:              now.AddDate(1, 0, 0),
		BasicConstraintsValid: true,
	}, nil
}
