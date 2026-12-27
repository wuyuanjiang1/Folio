//go:build !darwin && !linux && !windows

package deviceindex

import "github.com/pkg/sftp"

func diskStats(string) (*sftp.StatVFS, error) { return nil, sftp.ErrSSHFxOpUnsupported }
