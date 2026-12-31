// Command narrafork-executor is NarraFork's executor.
//
// The same program serves NarraFork's own machine as the local executor and other
// machines as a device. On a device it connects back to a NarraFork server
// (reverse dial) using a device URL + registration token, then serves file /
// command / grep / git RPCs so a narrator's tools can run on this machine. Build
// statically with:
//
//	CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o narrafork-executor ./cmd/narrafork-executor
package main

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/narrafork/executor/internal/buildinfo"
	"github.com/narrafork/executor/internal/codemode"
	"github.com/narrafork/executor/internal/config"
	"github.com/narrafork/executor/internal/handlers"
	"github.com/narrafork/executor/internal/protocol"
	"github.com/narrafork/executor/internal/rpc"
	"github.com/narrafork/executor/internal/session"
	"github.com/narrafork/executor/internal/transport"
)

func main() {
	// The local NarraFork on Windows starts its executor through this, so the
	// executor outlives it (see runDetach).
	if len(os.Args) > 1 && os.Args[1] == "detach" {
		if err := runDetach(os.Args[2:], os.Stdout); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	if len(os.Args) > 1 && os.Args[1] == "editor-stdio" {
		if err := runEditorStdio(os.Args[2:]); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	// One script that calls tools (code mode), started by NarraFork per script.
	if len(os.Args) == 2 && os.Args[1] == "code-mode" {
		if err := codemode.Run(os.Stdin, os.Stdout, os.Exit); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	// Asked by a running executor before it execs into this program: the format
	// of the handoff this program can take over (executor.reexec).
	if len(os.Args) == 2 && os.Args[1] == "--handoff-version" {
		fmt.Println(session.HandoffVersion)
		return
	}
	// Asked by the Windows installer before it registers `supervise`: whether
	// this program has it, and which revision of its upgrade-request protocol.
	if len(os.Args) == 2 && os.Args[1] == "--supervise-version" {
		fmt.Println(superviseVersion)
		return
	}
	if len(os.Args) == 2 && (os.Args[1] == "--version" || os.Args[1] == "version") {
		fmt.Printf("narrafork-executor %s\n", buildinfo.String())
		return
	}

	log.SetFlags(log.LstdFlags | log.Lmsgprefix)
	log.SetPrefix("[narrafork-executor] ")

	// Runs the executor in two slots, so a Windows device upgrades without
	// ending its sessions (supervise.go); as the service when the SCM started it.
	if len(os.Args) > 1 && os.Args[1] == "supervise" {
		supervise := func(ctx context.Context, ready func()) error {
			return runSupervise(ctx, ready, os.Args[2:])
		}
		handled, err := runAsServiceIfLaunchedBySCM(supervise)
		if err != nil {
			log.Fatalf("fatal: %v", err)
		}
		if handled {
			return
		}
		ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
		defer stop()
		if err := supervise(ctx, nil); err != nil {
			log.Fatalf("fatal: %v", err)
		}
		return
	}

	// On Windows, the process may have been launched by the Service Control
	// Manager rather than from a console. If so it must hand control to the
	// service dispatcher instead of running inline: the SCM waits for a status
	// report and kills a process that never sends one. Everywhere else — and in a
	// console session on Windows — this returns false and the run is ordinary.
	handled, err := runAsServiceIfLaunchedBySCM(run)
	if err != nil {
		log.Fatalf("fatal: %v", err)
	}
	if handled {
		return
	}

	if err := run(context.Background(), nil); err != nil {
		log.Fatalf("fatal: %v", err)
	}
}

/*
run performs the executor's actual work: load config, build handlers, and serve
until the context is cancelled.

Extracted from main so the Windows service path can invoke exactly the same logic.
A service must be able to (a) start work asynchronously and (b) report "running"
to the SCM promptly, which is what `ready` is for: it is closed once serving is
under way. It is nil for a console run, where nobody is waiting for the signal.
*/
func run(ctx context.Context, ready func()) error {
	// Ends serving early: a drained executor (executor.drain) exits by itself.
	ctx, endRun := context.WithCancel(ctx)
	defer endRun()
	// Sessions a previous image of this process handed over (executor.reexec).
	handoff, err := session.TakeHandoff()
	if err != nil {
		log.Printf("WARNING: %v; handed-over sessions are reported lost", err)
	}
	// The path this image runs from, recorded before an installer can replace
	// the file: SIGUSR2 upgrades to whatever is then installed there. A stored
	// upgrade runs from elsewhere and is told the installed program's path.
	program, err := os.Executable()
	if err != nil {
		log.Printf("WARNING: cannot tell where this program is installed: %v", err)
		program = ""
	}
	installed := takeInstalledProgram()
	if installed == "" {
		installed = program
	}
	cfg, err := config.Load()
	if err != nil {
		return fmt.Errorf("config error: %w", err)
	}
	supervised := cfg.Slot >= 0
	if supervised && cfg.ListenAddr != "" {
		// Two executors cannot listen on one address; under supervise they
		// connect out, each with its own connection.
		return fmt.Errorf("config error: an executor run by supervise connects out; --listen is not supported")
	}
	// Programs NarraFork sent this executor, when it keeps them itself.
	var stored *storedUpgrades
	if installed != "" && upgradesAreStored(cfg) {
		registration, err := registrationDir(cfg)
		if err == nil {
			stored = newStoredUpgrades(registration, installed, program)
			// Started by the service, not exec'd by a running executor.
			if program == installed && handoff == nil {
				stored.runStoredUpgrade()
			}
			settled := time.AfterFunc(settleAfter, stored.settle)
			defer settled.Stop()
		}
	}
	// Under supervise: set once this executor drains (see slots.go).
	var draining atomic.Bool

	guard := handlers.NewPathGuardWithRules(toGuardRules(cfg.EffectivePathRules()))
	if guard.Unrestricted() {
		log.Printf("WARNING: no path rules set; structured path RPCs may access any path the OS user can access")
	}
	// An unresolved deny still blocks its literal subtree, but a symlink or a
	// later-created directory can sidestep it, so it must not stay silent.
	for _, path := range guard.UnresolvedDenyRules() {
		log.Printf("WARNING: deny rule %q could not be resolved (missing path?); it blocks that literal path only", path)
	}
	if !cfg.DisableShell {
		log.Printf("WARNING: shell/PTY execution is enabled; --allow-root validates command cwd only and does not sandbox command text (use --disable-shell and OS isolation for a hard boundary)")
	}

	h := handlers.NewWithOptions(guard, 10*1024*1024, cfg.DisableShell)
	cache, editorErr := os.UserCacheDir()
	if editorErr == nil {
		editorErr = h.ReserveEditorPrivateRoot(filepath.Join(cache, "narrafork-executor-editor"))
	}
	if editorErr == nil {
		editorErr = os.MkdirAll(cache, 0o700)
	}
	if editorErr == nil {
		engine, err := handlers.NewEditorEngine(h, filepath.Join(cache, "narrafork-executor-editor"))
		editorErr = err
		if err == nil {
			h.SetEditorEngine(engine)
		}
	}
	if editorErr != nil {
		log.Printf("editor durable writer unavailable (legacy tools remain enabled): %v", editorErr)
	}
	dispatcher := rpc.NewDispatcher(h)

	platform := rpc.Platform{
		OS:   runtime.GOOS,
		Arch: runtime.GOARCH,
	}
	if !cfg.DisableShell {
		if runtime.GOOS == "windows" {
			platform.ShellType = "powershell"
			platform.ShellPath = "powershell.exe"
		} else {
			platform.ShellType = "bash"
			platform.ShellPath = shellPath()
		}
	}

	caps := rpc.Capabilities{
		Git:     hasBinary("git"),
		Ripgrep: hasBinary("rg"),
		PTY:     handlers.PtySupported() && !cfg.DisableShell,
		Shell:   !cfg.DisableShell,
		Features: []string{
			protocol.FeatureTransferUploadContentIdentityV1,
			protocol.FeaturePtyReadyStreamV1,
		},
	}

	if h.EditorEnabled() {
		caps.Features = append(caps.Features, protocol.FeatureEditorDurableWriteV1, protocol.FeatureEditorTargetQueueV1)
	}

	// Stops taking new sessions; nil without sessions (see executor.drain).
	var drainSessions func() []string
	// Upgrading in place (an exec that hands running sessions over) needs
	// sessions recorded on disk and a platform that can exec with them.
	var reexec handlers.ReexecFunc
	noReexec := "shell execution is disabled"
	// The local NarraFork hands its executor the user's proxy variables after
	// every connection: an executor started, or replaced in place, by an older
	// NarraFork may lack them. An executor on another machine keeps its own.
	if servesLocalNarraFork(cfg) {
		h.EnableProxyEnv()
		caps.Features = append(caps.Features, handlers.FeatureExecutorProxyEnvV1)
	}

	// Durable sessions belong to this process, not to a connection: they keep
	// running across reconnects and end only when killed or when we exit.
	if caps.PTY {
		sessions := session.NewManager(session.DefaultLimits())
		stateDir, journaled, err := useSessionStore(cfg, sessions, handoff)
		if err != nil {
			return err
		}
		noReexec = "session records are not on disk"
		if journaled {
			caps.Features = append(caps.Features, handlers.FeatureSessionJournalDiskV1)
			noReexec = "this platform cannot hand sessions over"
			if session.HandoffSupported {
				var announce func(string) func()
				if stored != nil {
					announce = stored.announce
				}
				reexec = newReexec(sessions, filepath.Join(filepath.Dir(stateDir), "handoff.json"), announce)
				// The RPC is offered to the local NarraFork only: an executor on
				// another machine is upgraded by its own installer (SIGUSR2 below)
				// or takes the program over its connection (executor.upgrade*).
				if _, local := cfg.ListenUnixPath(); local {
					h.SetReexec(reexec)
					caps.Features = append(caps.Features, handlers.FeatureExecutorReexecV1)
				}
			}
		}
		h.SetSessionManager(sessions)
		if supervised {
			// Sessions the predecessor in the other slot still holds are answered
			// "held by the previous executor", not "not found" (which means lost).
			registration, err := registrationDir(cfg)
			if err != nil {
				return fmt.Errorf("state directory: %w", err)
			}
			peer := otherSlot(cfg.Slot)
			h.SetPeerSessions(func(id string) bool { return !draining.Load() && peerHolds(registration, peer, id) })
			// This executor owns the slot now (its store lock): recorded so a
			// supervisor that stopped before recording it still finds it.
			if err := writeWorkerIdentity(registration, cfg.Slot, workerIdentity{Pid: os.Getpid(), Created: selfCreated()}); err != nil {
				log.Printf("WARNING: cannot record this executor for the supervisor: %v", err)
			}
		}
		var exitWhenDrained sync.Once
		drainSessions = func() []string {
			held, drained := sessions.Drain()
			exitWhenDrained.Do(func() {
				log.Printf("draining: %d sessions held; new sessions go to the successor", len(held))
				go func() {
					<-drained
					// Let a reply that found nothing held reach NarraFork first.
					time.Sleep(reexecReplyDelay)
					log.Printf("drained: no sessions left")
					endRun()
				}()
			})
			return held
		}
		h.SetDrain(drainSessions)
		caps.Features = append(
			caps.Features,
			handlers.FeatureExecutorDrainV1,
			handlers.FeatureSessionDurableV1,
			handlers.FeatureSessionExecV1,
			handlers.FeatureSessionExecExactV1,
		)
		defer sessions.Shutdown()
	} else if handoff != nil {
		discardHandoff(handoff)
	}

	// Signal handling belongs to the console path only. Under the SCM, shutdown
	// arrives as a service control request and the caller cancels ctx instead;
	// installing handlers there would be harmless but meaningless.
	if ready == nil {
		var stop context.CancelFunc
		ctx, stop = signal.NotifyContext(ctx, os.Interrupt, syscall.SIGTERM)
		defer stop()
	}
	watchUpgradeSignal(ctx, func() string {
		if stored != nil {
			return stored.current()
		}
		return installed
	}, reexec, noReexec)
	if !servesLocalNarraFork(cfg) {
		h.SetUpgrader(newUpgradeReceiver(cfg, stored, installed, reexec, noReexec))
		caps.Features = append(caps.Features, handlers.FeatureExecutorUpgradeV1)
	}

	log.Printf("starting executor: version=%s os=%s arch=%s git=%v rg=%v shell=%v cwd=%s",
		buildinfo.Version, platform.OS, platform.Arch, caps.Git, caps.Ripgrep, caps.Shell, cfg.DefaultCwd)

	// Reported before serving starts, not after it returns: these transports block
	// for the process's lifetime, so waiting for success would guarantee an SCM
	// start timeout. A connection failure afterwards is surfaced by the retry
	// loop's own logging and by the device showing offline in NarraFork.
	if ready != nil {
		ready()
	}

	if cfg.ListenAddr != "" {
		// Direct mode: listen for the NarraFork server to connect.
		server := transport.NewServer(cfg, dispatcher, platform, caps)
		if err := server.Run(ctx); err != nil && ctx.Err() == nil {
			return err
		}
	} else {
		// Reverse-dial mode: connect out to the NarraFork server.
		client := transport.NewClient(cfg, dispatcher, platform, caps)
		if supervised {
			registration, err := registrationDir(cfg)
			if err != nil {
				return fmt.Errorf("state directory: %w", err)
			}
			// Started into a slot already asked to drain (revived to serve its
			// recorded sessions): the very first hello says so, or NarraFork
			// would take this executor for the device's current one.
			marker := drainMarker(registration, cfg.Slot)
			if readDrainMarker(marker) != "" {
				draining.Store(true)
				client.Drain()
			}
			// Called again while draining for the sessions still held: the
			// rest happens once.
			var startDrain sync.Once
			go watchDrainMarker(ctx, marker, func() []string {
				draining.Store(true)
				var held []string
				if drainSessions != nil {
					held = drainSessions()
				}
				startDrain.Do(func() {
					if drainSessions == nil {
						// Nothing to serve to the end: give the successor the device now.
						log.Printf("draining: this executor holds no sessions")
						go func() {
							time.Sleep(reexecReplyDelay)
							endRun()
						}()
					}
					client.Drain()
				})
				return held
			})
		}
		if err := client.Run(ctx); err != nil && ctx.Err() == nil {
			return err
		}
	}
	log.Printf("shutting down")
	return nil
}

// toGuardRules converts validated config rules into guard rules. Config already
// rejected unknown actions, so anything not "deny" is an allow.
func toGuardRules(rules []config.PathRule) []handlers.PathRule {
	out := make([]handlers.PathRule, 0, len(rules))
	for _, rule := range rules {
		action := handlers.RuleAllow
		if rule.Action == "deny" {
			action = handlers.RuleDeny
		}
		out = append(out, handlers.PathRule{Action: action, Path: rule.Path})
	}
	return out
}

func hasBinary(name string) bool {
	_, err := exec.LookPath(name)
	return err == nil
}

func shellPath() string {
	if s := os.Getenv("SHELL"); s != "" {
		return s
	}
	return "/bin/sh"
}

// useSessionStore gives sessions their records on disk, so a restarted executor
// still serves what its sessions printed and how they ended. When the disk is
// unusable sessions only live in memory (journaled is false). A directory held
// by another executor process is fatal instead: that process serves this
// registration, and starting without its records could still take the listener
// from it while it restores them, leaving a server that has none.
//
// handoff (may be nil) holds the sessions a previous image of this process
// handed over; they are adopted, or released when they cannot be.
func useSessionStore(cfg *config.Config, sessions *session.Manager, handoff *session.HandoffState) (dir string, journaled bool, err error) {
	defer func() {
		if !journaled && handoff != nil {
			discardHandoff(handoff)
		}
	}()
	dir, err = sessionStateDir(cfg)
	if err != nil {
		log.Printf("WARNING: session records stay in memory only: %v", err)
		return "", false, nil
	}
	store, err := session.NewDiskStore(dir)
	if errors.Is(err, session.ErrStoreInUse) {
		return "", false, fmt.Errorf("another executor process serves this registration: %w", err)
	}
	if err != nil {
		log.Printf("WARNING: session records stay in memory only: %v", err)
		return "", false, nil
	}
	if handoff != nil {
		err = sessions.UseStoreAdopting(store, handoff, handlers.SessionAdopter())
		handoff = nil // adopted or released by UseStoreAdopting
	} else {
		err = sessions.UseStore(store)
	}
	if err != nil {
		_ = store.Close()
		log.Printf("WARNING: session records stay in memory only: %v", err)
		return "", false, nil
	}
	return dir, true, nil
}

// discardHandoff stops handed-over sessions that cannot be followed, instead
// of leaving them running out of reach.
func discardHandoff(handoff *session.HandoffState) {
	adopter := handlers.SessionAdopter()
	for _, e := range handoff.Sessions {
		adopter.Abandon(e.Kind, e.Process)
	}
	log.Printf("WARNING: %d handed-over sessions could not be adopted", len(handoff.Sessions))
}

// sessionStateDir is where this executor keeps its session records: one
// directory per registration (server and device), so executors that share an
// account and a state directory never restore, and so never serve, each
// other's sessions — not even for two servers that both call the device by the
// same name. The readable device prefix only helps an operator find it.
func sessionStateDir(cfg *config.Config) (string, error) {
	registration, err := registrationDir(cfg)
	if err != nil {
		return "", err
	}
	return slotSessionsDir(registration, cfg.Slot), nil
}

// registrationDir holds one registration's state: its session records (per
// slot, see slotSessionsDir) and, under `supervise`, the slots' drain markers.
func registrationDir(cfg *config.Config) (string, error) {
	base := cfg.StateDir
	if base == "" {
		// A systemd unit with StateDirectory= sets STATE_DIRECTORY; it is a default
		// only, so an explicit stateDir in the config still wins.
		if dirs := os.Getenv("STATE_DIRECTORY"); dirs != "" {
			base = strings.Split(dirs, ":")[0]
		}
	}
	if base == "" {
		dir, err := config.DefaultStateDir()
		if err != nil {
			return "", err
		}
		base = dir
	}
	device := strings.Map(func(r rune) rune {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			return r
		}
		return '_'
	}, cfg.DeviceRef)
	if len(device) > 64 {
		device = device[:64]
	}
	if device == "" {
		device = "default"
	}
	registration := sha256.Sum256([]byte(strings.Join([]string{cfg.ServerURL, cfg.ListenAddr, cfg.DeviceRef}, "\n")))
	return filepath.Join(base, fmt.Sprintf("%s-%x", device, registration[:8])), nil
}
