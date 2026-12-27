package main

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"time"

	di "isletdrive.local/core/pkg/deviceindex"
)

const volumeSocket = "/run/cloudreve-node-volumes.sock"

// The live inventory is re-read on the very same Unix connection that
// receives the grant. A previous offline probe is never trusted for access.
func (c *nodeController) limits(ctx context.Context, disks []di.ManagedDisk) ([]string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	c.disks, c.adapter = disks, true
	state := c.statusLocked()
	out := make([]string, len(disks))
	for i, d := range state.Disks {
		modes := make([]byte, len(d.Roots))
		for j, r := range d.Roots {
			modes[j] = '-'
			if !state.Paused && d.Available {
				switch effectiveMode(r.Mode, "rw", disks[i].Limits[j]) {
				case "ro":
					modes[j] = 'r'
				case "rw":
					modes[j] = 'w'
				}
			}
		}
		out[i] = string(modes)
	}
	return out, nil
}

func (c *nodeController) connect(ctx context.Context, link di.Link, socket string) error {
	disks, err := di.ManagedInventory(ctx, socket)
	c.mu.Lock()
	if ctx.Err() != nil {
		c.mu.Unlock()
		return ctx.Err()
	}
	c.adapter = err == nil
	if err == nil {
		c.disks = disks
	}
	c.mu.Unlock()
	if err != nil {
		return err
	}
	return link.ServeManagedPolicy(ctx, socket, di.ManagedPolicy{
		Limits: func(current []di.ManagedDisk) ([]string, error) {
			return c.limits(ctx, current)
		},
		Authorize: func(selected []di.LocalChoice) error {
			return c.authorize(ctx, selected)
		},
		Ready: func(selected []di.LocalChoice) {
			c.mu.Lock()
			defer c.mu.Unlock()
			if ctx.Err() == nil {
				c.online, c.selected = true, selected
				fmt.Println("Connected. Local share policy active.")
			}
		},
	})
}

func (c *nodeController) serve(ctx context.Context, link di.Link, socket string) error {
	const initialDelay = 3 * time.Second
	delay := initialDelay
	for ctx.Err() == nil {
		start := time.Now()
		active, cancel := context.WithCancel(ctx)
		attempt := &nodeAttempt{cancel: cancel, done: make(chan struct{})}
		c.mu.Lock()
		c.current = attempt
		c.mu.Unlock()

		err := c.connect(active, link, socket)
		c.mu.Lock()
		restart := active.Err() != nil || errors.Is(err, errReplan)
		c.online, c.selected, c.current = false, nil, nil
		close(attempt.done)
		c.mu.Unlock()
		cancel()

		if ctx.Err() != nil || errors.Is(err, di.ErrUnpaired) {
			return err
		}
		if restart {
			delay = initialDelay
			continue
		}
		if time.Since(start) > time.Minute {
			delay = initialDelay
		}
		fmt.Fprintln(os.Stderr, "Managed link or local volume adapter unavailable. Retrying.")
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-c.changed:
			delay = initialDelay
		case <-time.After(delay):
			if time.Since(start) < delay+4*time.Second {
				delay = min(time.Minute, 2*delay)
			}
		}
	}
	return ctx.Err()
}

func runManagedWeb(ctx context.Context, file string, link di.Link) int {
	inherit := os.Getenv("ISLET_NODE_INHERIT")
	if inherit != "" && inherit != "0" && inherit != "1" {
		fmt.Fprintln(os.Stderr, "Invalid ISLET_NODE_INHERIT value.")
		return 78
	}
	ctl, err := newNodeController(filepath.Dir(file), inherit == "1")
	if err != nil {
		fmt.Fprintln(os.Stderr, "Missing or unsafe local share policy.")
		return 78
	}
	stop, err := startNodeWeb(ctx, ctl, link)
	if err != nil {
		fmt.Fprintln(os.Stderr, "Local sharing console unavailable.")
		// Tailscale can still be assigning the address when the service starts.
		// A bind failure is retryable under Restart=on-failure, unlike bad config.
		var bind *net.OpError
		if errors.As(err, &bind) && bind.Op == "listen" {
			return 1
		}
		return 78
	}
	defer stop()
	if err = ctl.serve(ctx, link, volumeSocket); errors.Is(err, di.ErrUnpaired) {
		fmt.Fprintln(os.Stderr, "Pairing revoked. Reconnect disabled.")
		return 77
	}
	return 0
}
