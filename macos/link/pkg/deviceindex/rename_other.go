//go:build !linux && !windows && !darwin

package deviceindex

import "os"

func noReplace(*os.File, string, *os.File, string) error { return os.ErrPermission }
