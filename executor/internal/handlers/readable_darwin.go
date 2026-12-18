package handlers

import "golang.org/x/sys/unix"

// select, not poll: poll(2) does not support devices such as PTY masters on
// macOS. select is limited to descriptors below FD_SETSIZE.
func canWaitReadable(fd int) bool { return fd < unix.FD_SETSIZE }

// waitReadable blocks until fd or wake is readable (or fd has hung up or
// failed, which a read then reports); ready says whether fd is.
func waitReadable(fd, wake int) (ready bool, err error) {
	var set unix.FdSet
	set.Set(fd)
	set.Set(wake)
	if _, err := unix.Select(max(fd, wake)+1, &set, nil, nil, nil); err != nil {
		return false, err
	}
	return set.IsSet(fd), nil
}
