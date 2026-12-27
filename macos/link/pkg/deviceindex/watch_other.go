//go:build !linux

package deviceindex

import (
	"context"
	"time"
)

func watch(context.Context, *Device, time.Duration) bool { return false }
