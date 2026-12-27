//go:build without_winfsp

package main

import di "isletdrive.local/windows/internal/link"

// Keep application browsing via OpenExplorer but never load a filesystem DLL.
func newExplorer(string, di.Link) explorerControl { return nil }
