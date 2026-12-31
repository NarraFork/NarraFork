//go:build windows

package main

import "errors"

func execProgram(string, []string) error {
	return errors.New("not possible on Windows")
}
