package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"
)

const gibibyte = 1024 * 1024 * 1024

func main() {
	if err := run(os.Args[1:]); err != nil {
		log.Print(err)
		os.Exit(1)
	}
}

func run(args []string) error {
	if len(args) == 0 {
		return errors.New("expected init, serve, probe, smoke, new-account, or new-archive-key")
	}
	switch args[0] {
	case "publish":
		return publishRelease(args[1:])
	case "init":
		return initialize(args[1:])
	case "serve":
		return serve(args[1:])
	case "probe":
		return probe(args[1:])
	case "smoke":
		return smoke(args[1:])
	case "new-account":
		return newAccount(args[1:])
	case "new-archive-key":
		return newArchiveKey(args[1:])
	default:
		return errors.New("expected init, serve, probe, smoke, new-account, or new-archive-key")
	}
}

func serve(args []string) error {
	flags := flag.NewFlagSet("serve", flag.ContinueOnError)
	listen := flags.String("listen", ":18766", "HTTPS address")
	secrets := flags.String("secrets", "/secrets", "TLS and account credential directory")
	updates := flags.String("updates", "/updates", "published package directory")
	backups := flags.String("backups", "/backups", "persistent backup directory")
	archiveKey := flags.String("archive-key", "", "optional workspace archive Ed25519 seed file")
	archivePermit := flags.String("archive-permit", "", "optional administrator-signed workspace archive permit")
	limits := backupLimits{}
	flags.Int64Var(&limits.uploadBytes, "max-upload-bytes", gibibyte, "maximum bytes in a snapshot")
	flags.Int64Var(&limits.accountBytes, "max-account-bytes", 8*gibibyte, "maximum stored bytes per account")
	flags.Int64Var(&limits.totalBytes, "max-total-bytes", 32*gibibyte, "maximum total stored bytes")
	flags.IntVar(&limits.accountCount, "max-account-files", 128, "maximum snapshots per account")
	flags.IntVar(&limits.totalCount, "max-total-files", 1024, "maximum total snapshots")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() != 0 || !limits.valid() {
		return errors.New("invalid service arguments or backup limits")
	}
	accounts, err := loadAccounts(filepath.Join(*secrets, "accounts"))
	if err != nil {
		return err
	}
	keypair, err := tls.LoadX509KeyPair(filepath.Join(*secrets, "tls.crt"), filepath.Join(*secrets, "tls.key"))
	if err != nil {
		return fmt.Errorf("load HTTPS identity: %w", err)
	}
	if _, err := os.Stat(*updates); err != nil {
		return fmt.Errorf("check update directory: %w", err)
	}
	lock, err := lockBackupDirectory(*backups)
	if err != nil {
		return err
	}
	defer lock.Close()
	if err := clearIncompleteUploads(*backups); err != nil {
		return fmt.Errorf("clean interrupted uploads: %w", err)
	}
	handler := newService(accounts, *updates, *backups, limits)
	if key := os.Getenv("TM_UPDATE_PUBLISHER"); key != "" {
		handler.catalog, err = newCatalog(*updates, key)
		if err != nil {
			return err
		}
		if _, err = handler.catalog.current("stable"); err != nil {
			log.Printf("stable updates unavailable: %v", err)
		}
	}
	if admin := os.Getenv("TM_SYNC_ADMIN"); admin != "" {
		archive, err := readArchiveConfig(admin, *archiveKey, *archivePermit)
		if err != nil {
			return err
		}
		handler.workspace, err = newWorkspaceSync(*backups, admin, os.Getenv("TM_SYNC_ACCOUNTS"), accounts, archive)
		if err != nil {
			return err
		}
		if file := os.Getenv("TM_NAS_PEERS"); file != "" {
			if handler.workspace.deviceAuth == nil {
				return errors.New("live membership requires device authentication")
			}
			handler.workspace.peerFile = file
			if _, err := handler.workspace.readMembers(); err != nil {
				return err
			}
		}
	} else if *archiveKey != "" || *archivePermit != "" {
		return errors.New("workspace archive requires TM_SYNC_ADMIN")
	}
	// ReadTimeout 覆盖整个请求（含请求体）。按最大上传量与最低吞吐计算，
	// 避免慢链路的大快照被固定时长掐断，同时保留对慢速请求的上限。
	readTimeout := time.Duration(limits.uploadBytes/(64*1024)) * time.Second
	if readTimeout < 30*time.Minute {
		readTimeout = 30 * time.Minute
	}
	if readTimeout > 2*time.Hour {
		readTimeout = 2 * time.Hour
	}
	server := &http.Server{
		Addr:              *listen,
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       readTimeout,
		WriteTimeout:      30 * time.Minute,
		IdleTimeout:       45 * time.Second,
		MaxHeaderBytes:    16 * 1024,
		TLSConfig: &tls.Config{
			MinVersion:   tls.VersionTLS12,
			Certificates: []tls.Certificate{keypair},
		},
	}
	// net/http's default TLS-error log can include attacker-controlled input.
	server.ErrorLog = log.New(io.Discard, "", 0)
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	shutdownDone := make(chan struct{})
	go func() {
		defer close(shutdownDone)
		<-ctx.Done()
		drain, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := server.Shutdown(drain); err != nil {
			server.Close()
		}
	}()
	log.Printf("TeamManager NAS HTTPS listening on %s", *listen)
	if err := server.ListenAndServeTLS("", ""); !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	<-shutdownDone
	return nil
}

func probe(args []string) error {
	flags := flag.NewFlagSet("probe", flag.ContinueOnError)
	address := flags.String("url", "https://127.0.0.1:18766/healthz", "local HTTPS health URL")
	certificate := flags.String("certificate", "/secrets/tls.crt", "configured leaf certificate or chain")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("unexpected probe arguments")
	}
	file, err := os.ReadFile(*certificate)
	if err != nil {
		return err
	}
	first, _ := pem.Decode(file)
	if first == nil || first.Type != "CERTIFICATE" {
		return errors.New("probe TLS certificate is invalid")
	}
	leaf, err := x509.ParseCertificate(first.Bytes)
	if err != nil {
		return err
	}
	client := &http.Client{
		Timeout: 3 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return errors.New("unexpected health redirect")
		},
		Transport: &http.Transport{TLSClientConfig: &tls.Config{
			MinVersion: tls.VersionTLS12,
			// The loopback probe pins the exact configured leaf. The external
			// certificate SAN belongs to the NAS address, rather than loopback.
			InsecureSkipVerify: true,
			VerifyConnection: func(state tls.ConnectionState) error {
				now := time.Now()
				if len(state.PeerCertificates) == 0 || !bytes.Equal(state.PeerCertificates[0].Raw, leaf.Raw) ||
					now.Before(leaf.NotBefore) || now.After(leaf.NotAfter) {
					return errors.New("health TLS identity mismatch or expired")
				}
				return nil
			},
		}},
	}
	request, err := http.NewRequest(http.MethodGet, *address, nil)
	if err != nil || request.URL.Scheme != "https" {
		return errors.New("health probe requires an HTTPS URL")
	}
	response, err := client.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	body, err := io.ReadAll(io.LimitReader(response.Body, 4))
	if err != nil || response.StatusCode != http.StatusOK || string(body) != "ok\n" {
		return errors.New("health response did not match expected status and content")
	}
	return nil
}
