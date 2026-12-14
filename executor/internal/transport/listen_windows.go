//go:build windows

package transport

import (
	"errors"
	"net"
)

// listenUnix is not available on Windows (config validation already refuses it).
func listenUnix(string) (net.Listener, error) {
	return nil, errors.New("unix socket listening is not supported on Windows")
}
