package handlers

import (
	"fmt"
	"os"
	"runtime"
	"strings"

	"github.com/narrafork/executor/internal/protocol"
)

// FeatureExecutorReexecV1 advertises executor.reexec (generated from
// shared/executor-protocol).
const FeatureExecutorReexecV1 = protocol.FeatureExecutorReexecV1

// ReexecFunc replaces the executor's program in place: it prepares the handoff
// and returns, and the exec follows once the reply has been sent.
type ReexecFunc func(program, sha256 string) error

// SetReexec enables executor.reexec. Only an executor serving its local
// NarraFork installs it (see cmd/narrafork-executor).
func (h *Handlers) SetReexec(fn ReexecFunc) { h.reexec = fn }

// ExecutorReexec handles executor.reexec.
func (h *Handlers) ExecutorReexec(params map[string]any) (any, error) {
	if h.reexec == nil {
		return nil, fmt.Errorf("this executor cannot replace its program in place")
	}
	var p protocol.ExecutorReexecParams
	if err := protocol.Decode(params, &p); err != nil {
		return nil, err
	}
	if p.Program == "" || p.Sha256 == "" {
		return nil, fmt.Errorf("program and sha256 are required")
	}
	if err := h.reexec(p.Program, p.Sha256); err != nil {
		return nil, err
	}
	return map[string]any{}, nil
}

// FeatureExecutorDrainV1 advertises executor.drain.
const FeatureExecutorDrainV1 = protocol.FeatureExecutorDrainV1

// DrainFunc stops taking sessions and returns the ids still held; the
// executor exits once it holds none.
type DrainFunc func() []string

// SetDrain enables executor.drain.
func (h *Handlers) SetDrain(fn DrainFunc) { h.drain = fn }

// ExecutorDrain handles executor.drain.
func (h *Handlers) ExecutorDrain(map[string]any) (any, error) {
	if h.drain == nil {
		return nil, fmt.Errorf("this executor cannot drain")
	}
	return protocol.ExecutorDrainResult{Sessions: h.drain()}, nil
}

// FeatureExecutorProxyEnvV1 advertises executor.proxyEnv.
const FeatureExecutorProxyEnvV1 = protocol.FeatureExecutorProxyEnvV1

// proxyEnvKeys are the only variables executor.proxyEnv may set or unset.
var proxyEnvKeys = []string{"HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"}

// EnableProxyEnv enables executor.proxyEnv. Only an executor serving its local
// NarraFork installs it (see cmd/narrafork-executor).
func (h *Handlers) EnableProxyEnv() { h.proxyEnv = true }

// ExecutorProxyEnv handles executor.proxyEnv: it replaces the proxy variables
// in this process's environment, which every process it starts from now on
// inherits (gitWorkspaceEnv and the session layer read os.Environ).
func (h *Handlers) ExecutorProxyEnv(params map[string]any) (any, error) {
	if !h.proxyEnv {
		return nil, fmt.Errorf("this executor does not take its proxy settings from NarraFork")
	}
	var p protocol.ExecutorProxyEnvParams
	if err := protocol.Decode(params, &p); err != nil {
		return nil, err
	}
	allowed := make(map[string]bool, len(proxyEnvKeys))
	for _, key := range proxyEnvKeys {
		allowed[key] = true
	}
	for key, value := range p.Vars {
		if !allowed[key] {
			return nil, fmt.Errorf("%q is not a proxy variable", key)
		}
		if strings.ContainsAny(value, "\x00\r\n") || len(value) > 4096 {
			return nil, fmt.Errorf("invalid value for %s", key)
		}
	}
	set, unset := proxyEnvChanges(p.Vars, runtime.GOOS == "windows")
	for _, key := range unset {
		if err := os.Unsetenv(key); err != nil {
			return nil, err
		}
	}
	for key, value := range set {
		if err := os.Setenv(key, value); err != nil {
			return nil, err
		}
	}
	return map[string]any{}, nil
}

// proxyEnvChanges turns the variables NarraFork sent into what to set and what
// to unset. Each spelling is its own variable on Unix. Windows variable names
// ignore case, so there each pair (HTTPS_PROXY and https_proxy) is one variable:
// it takes the upper-case value, else the lower-case one, and is written once,
// never set under one spelling and then removed under the other.
func proxyEnvChanges(vars map[string]string, caseInsensitive bool) (map[string]string, []string) {
	set := map[string]string{}
	var unset []string
	if !caseInsensitive {
		for _, key := range proxyEnvKeys {
			if value := vars[key]; value != "" {
				set[key] = value
			} else {
				unset = append(unset, key)
			}
		}
		return set, unset
	}
	for i := 0; i < len(proxyEnvKeys); i += 2 {
		upper, lower := proxyEnvKeys[i], proxyEnvKeys[i+1]
		value := vars[upper]
		if value == "" {
			value = vars[lower]
		}
		if value != "" {
			set[upper] = value
		} else {
			unset = append(unset, upper)
		}
	}
	return set, unset
}
