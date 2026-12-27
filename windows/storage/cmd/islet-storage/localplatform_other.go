//go:build !windows && !darwin

package main

import "os"

func (m *manager) enableLocalDesktopForTest() {}

func (m *manager) isDesktopSession() bool { return true }

func openNoFollow(p string) (*os.File, error) { return os.OpenFile(p, os.O_RDWR, 0600) }

func localDirAttrsOK(string) bool { return true }
