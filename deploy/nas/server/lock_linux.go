package main

import (
	"fmt"
	"os"
	"path/filepath"
	"syscall"
)

func lockBackupDirectory(root string) (*os.File, error) {
	file, err := os.OpenFile(filepath.Join(root, ".service-lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, fmt.Errorf("open backup volume lock: %w", err)
	}
	if err := syscall.Flock(int(file.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		file.Close()
		return nil, fmt.Errorf("lock backup volume for one service instance: %w", err)
	}
	return file, nil
}

func publishSnapshot(staged, final string) error {
	return os.Link(staged, final)
}

func replaceWorkspaceState(staged, final string) error {
	return os.Rename(staged, final)
}

func syncDirectory(path string) error {
	directory, err := os.Open(path)
	if err != nil {
		return err
	}
	defer directory.Close()
	return directory.Sync()
}
