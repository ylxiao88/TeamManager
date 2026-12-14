package main

import (
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"unsafe"
)

var kernel32 = syscall.NewLazyDLL("kernel32.dll")
var lockFileEx = kernel32.NewProc("LockFileEx")
var moveFileEx = kernel32.NewProc("MoveFileExW")

func lockBackupDirectory(root string) (*os.File, error) {
	file, err := os.OpenFile(filepath.Join(root, ".service-lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	const exclusive, failImmediately = 2, 1
	var position syscall.Overlapped
	ok, _, err := lockFileEx.Call(file.Fd(), exclusive|failImmediately, 0, 1, 0, uintptr(unsafe.Pointer(&position)))
	if ok == 0 {
		file.Close()
		return nil, fmt.Errorf("lock backup volume for one service instance: %w", err)
	}
	return file, nil
}

func publishSnapshot(staged, final string) error {
	return moveStateFile(staged, final, 0)
}

func replaceWorkspaceState(staged, final string) error {
	const replaceExisting = 1
	return moveStateFile(staged, final, replaceExisting)
}

func moveStateFile(staged, final string, flags uintptr) error {
	from, err := syscall.UTF16PtrFromString(staged)
	if err != nil {
		return err
	}
	to, err := syscall.UTF16PtrFromString(final)
	if err != nil {
		return err
	}
	// Write-through persists the move on return.
	const writeThrough = 8
	ok, _, err := moveFileEx.Call(uintptr(unsafe.Pointer(from)), uintptr(unsafe.Pointer(to)), flags|writeThrough)
	if ok == 0 {
		return err
	}
	return nil
}

func syncDirectory(path string) error {
	// Win32 cannot flush opened directory handles. File publishing uses write-through.
	return verifyDirectory(path)
}
