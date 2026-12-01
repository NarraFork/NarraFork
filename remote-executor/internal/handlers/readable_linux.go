package handlers

import "golang.org/x/sys/unix"

func canWaitReadable(int) bool { return true }

// waitReadable blocks until fd or wake is readable (or fd has hung up or
// failed, which a read then reports); ready says whether fd is.
func waitReadable(fd, wake int) (ready bool, err error) {
	fds := []unix.PollFd{{Fd: int32(fd), Events: unix.POLLIN}, {Fd: int32(wake), Events: unix.POLLIN}}
	if _, err := unix.Poll(fds, -1); err != nil {
		return false, err
	}
	return fds[0].Revents != 0, nil
}
