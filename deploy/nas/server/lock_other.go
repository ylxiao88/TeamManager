//go:build !linux && !windows

package main

import (
	"errors"
	"os"
)

func lockBackupDirectory(string) (*os.File, error) {
	return nil, errors.New("serving a durable NAS backup volume requires Linux")
}

func publishSnapshot(string, string) error { return errors.New("unsupported filesystem") }

func replaceWorkspaceState(string, string) error { return errors.New("unsupported filesystem") }

func syncDirectory(string) error { return errors.New("unsupported filesystem") }
