import { execFile, spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { promisify } from "node:util";
import type {
  Runtime,
  RuntimeExecOptions,
  RuntimeProcess,
  SessionMount,
  SpawnRequest,
} from "@picco-agent/core";

const execFileAsync = promisify(execFile);

/**
 * Cap on a command's captured output. Exceeding it kills the child and rejects — a runaway command
 * can't exhaust host memory.
 */
const MAX_OUTPUT_BYTES = 1024 * 1024;

/**
 * Pi flags that turn off context files, resource discovery and startup network operations for a
 * bare session. `--no-extensions` also turns off Pi's built-in extensions, MCP included. Pi still
 * loads skills, prompts and extensions passed on the command line, including built-ins named as
 * `builtin:<name>`, such as the model providers core adds to a bare session.
 */
const BARE_ARGS = [
  "--no-context-files",
  "--no-extensions",
  "--no-skills",
  "--no-prompt-templates",
  "--offline",
];

const HOME = os.homedir();
const BWRAP = "bwrap";
const FHS_PATH = "/usr/local/bin:/usr/bin:/bin";
/**
 * PATH inside the sandbox. The jail mounts only `/usr` read-only, so it can see toolchain bins only
 * under `/usr` — every candidate below is gated on `/usr` (a bin dir the sandbox can't reach is
 * useless on PATH). This requires `pi`/`node` to be a system install under `/usr`; a toolchain
 * under `$HOME` (nvm, fnm) is invisible in the jail and deliberately not added.
 *
 * `process.execPath`'s directory is added when Node and `pi` live beside each other. We also locate
 * `pi` on the host PATH because package-manager shims may live in a different directory.
 */
const DEFAULT_PATH = (() => {
  const dirs: string[] = [];
  const execDir = path.dirname(process.execPath);
  if (execDir.startsWith("/usr/")) dirs.push(execDir);
  const piDir = findOnHostPath("pi");
  if (piDir && piDir.startsWith("/usr/")) dirs.push(piDir);
  dirs.push(FHS_PATH);
  return [...new Set(dirs)].join(":");
})();

/**
 * The directory of the first `bin` on the host PATH, or undefined. Used to locate the pi CLI so the
 * sandbox PATH can include it even when the package-manager shim is separate from Node.
 */
function findOnHostPath(bin: string): string | undefined {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (dir && existsSync(path.join(dir, bin))) return dir;
  }
  return undefined;
}

/**
 * A mount entry: a bare string is mounted read-write (host path = sandbox path).
 */
export type MountEntry = string | SessionMount;

/**
 * A Pi profile of its own for each session, in place of sharing `agentDir` read-write.
 */
export interface SessionAgentDir {
  /**
   * Create the session's profile and resolve to its absolute path. Called before every spawn. The
   * directory is mounted read-write, so a new one each time keeps a session's writes from later
   * ones.
   */
  create: (spec: SpawnRequest) => string | Promise<string>;
  /**
   * Names of `agentDir` entries that appear read-only in every profile. Missing ones are skipped.
   */
  shared: string[];
}

export interface BwrapOptions {
  /**
   * Existing absolute Pi profile directory, mounted read-write. Session overrides stay in `.pi/`.
   */
  agentDir?: string;
  /**
   * Give each session its own profile. `agentDir` is then only the source of the shared entries: no
   * session or command can write it, and `exec` commands get no profile from it.
   */
  sessionAgentDir?: SessionAgentDir;
  /**
   * Host env var names forwarded into the sandbox (e.g. ANTHROPIC_API_KEY).
   */
  env?: string[];
  /**
   * Default TMPDIR to the worker or command's working directory.
   */
  tmpDir?: "cwd";
  /**
   * Extra mounts (host path = sandbox path unless `target` says otherwise). Strings mount
   * read-write; pass { source, mode: "ro" } for read-only (e.g. a workspace layout's extra
   * node_modules trees).
   */
  mounts?: MountEntry[];
  /**
   * PATH inside the sandbox. Only affects commands the agent runs.
   */
  path?: string;
}

/**
 * The bubblewrap Runtime (see the file header for what it isolates).
 */
export function bwrap(options: BwrapOptions = {}): Runtime {
  if (options.agentDir !== undefined) {
    if (!path.isAbsolute(options.agentDir)) throw new Error("agentDir must be an absolute path");
    options = { ...options, agentDir: realpathSync(options.agentDir) };
  }
  const { sessionAgentDir } = options;
  if (sessionAgentDir) {
    if (!options.agentDir) throw new Error("sessionAgentDir requires agentDir");
    for (const name of sessionAgentDir.shared) {
      if (name !== path.basename(name) || ["", ".", ".."].includes(name))
        throw new Error(`Shared agentDir entry must be a single file or directory name: ${name}`);
    }
  }
  return {
    name: "bwrap",

    async check(): Promise<void> {
      try {
        await execFileAsync(BWRAP, ["--version"]);
      } catch (err) {
        throw new Error(
          `bwrap is not available on this host (install bubblewrap ≥ 0.8): ${
            err instanceof Error ? err.message : String(err)
          }`,
          { cause: err },
        );
      }
      // Verify node is available (pi is a Node.js CLI).
      await execFileAsync("node", ["--version"]);
      // Verify pi CLI is available on PATH.
      await execFileAsync("pi", ["--version"]);
    },

    async spawn(spec: SpawnRequest): Promise<RuntimeProcess> {
      // Write pi's config files to the workspace before spawning.
      const session = sessionAgentDir
        ? await createSessionOptions(options, sessionAgentDir, spec)
        : options;
      const args = buildSessionArgs(session, spec);
      const env = buildSpawnEnv(session, spec.cwd, spec.env);
      writeSessionConfig(
        spec,
        path.join(spec.cwd, session.agentDir ? ".pi" : ".pi/agent"),
        !!session.agentDir,
      );
      const child = spawn(BWRAP, args, {
        stdio: ["pipe", "pipe", "pipe"],
        env,
      });
      return wrapChild(child);
    },

    async exec(opts: RuntimeExecOptions): Promise<string> {
      const mounts = normalizeMounts(options.mounts);
      // A command belongs to no session, so with per-session profiles it has none.
      let profile: BwrapOptions = options;
      if (sessionAgentDir) {
        assertUnwritable(options.agentDir!, sessionAgentDir.shared, [
          ...mounts,
          { source: opts.cwd, mode: "rw" },
        ]);
        profile = { ...options, agentDir: undefined };
      }
      if (profile.agentDir) mounts.unshift({ source: profile.agentDir, mode: "rw" });
      const args = buildBwrapArgs(opts.cwd, mounts);
      args.push("sh", "-c", opts.command);

      return execCollect(BWRAP, args, {
        env: buildSpawnEnv(profile, opts.cwd),
        timeoutMs: opts.timeoutMs,
      });
    },
  };
}

/**
 * The options for one session with a profile of its own: the new directory takes the place of
 * `agentDir`, and the shared entries are mounted into it read-only.
 */
async function createSessionOptions(
  options: BwrapOptions,
  { create, shared }: SessionAgentDir,
  spec: SpawnRequest,
): Promise<BwrapOptions> {
  const source = options.agentDir!;
  const created = await create(spec);
  if (!path.isAbsolute(created)) throw new Error("A session agentDir must be an absolute path");
  const agentDir = realpathSync(created);
  if (containsPath(source, agentDir) || containsPath(agentDir, source))
    throw new Error("A session agentDir must be separate from the shared agentDir");
  const mounts = normalizeMounts(options.mounts);
  assertUnwritable(source, shared, [
    ...mounts,
    ...(spec.mounts ?? []),
    { source: spec.cwd, mode: "rw" },
    { source: spec.sessionDir ?? spec.cwd, mode: "rw" },
  ]);
  for (const name of shared) {
    const entry = path.join(source, name);
    if (!existsSync(entry)) continue;
    const target = path.join(agentDir, name);
    // bwrap would follow a link left at the target and mount somewhere else.
    if (lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error(`Session agentDir entry must not be a symlink: ${target}`);
    mounts.push({ source: entry, target, mode: "ro" });
  }
  return { ...options, agentDir, mounts };
}

/**
 * Reject any writable mount that reaches the shared profile, or a file one of its shared entries
 * links to.
 */
function assertUnwritable(agentDir: string, shared: string[], mounts: SessionMount[]): void {
  const entries = shared.map((name) => path.join(agentDir, name)).filter((p) => existsSync(p));
  const guarded = [agentDir, ...entries.map((p) => realpathSync(p))];
  for (const mount of mounts) {
    if (mount.mode !== "rw" || !existsSync(mount.source)) continue;
    const source = realpathSync(mount.source);
    if (guarded.some((p) => containsPath(p, source) || containsPath(source, p)))
      throw new Error(`Writable mount ${mount.source} would expose the shared agentDir`);
  }
}

/**
 * Normalize MountEntry[] to the shape buildBwrapArgs takes.
 */
function normalizeMounts(mounts: MountEntry[] = []): SessionMount[] {
  return mounts.map((m) => (typeof m === "string" ? { source: m, mode: "rw" as const } : m));
}

/**
 * Write Pi configuration under `dir` and the bridge connection under `{cwd}/.picco`. Every field
 * passes through to Pi. Shared-profile mode writes project overrides only and rejects profile-only
 * model definitions and provider-backed MCP authentication.
 */
export function writeSessionConfig(spec: SpawnRequest, dir: string, sharedProfile = false): void {
  if (sharedProfile) {
    for (const file of [dir, path.join(dir, "settings.json"), path.join(dir, "mcp.json")]) {
      if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink())
        throw new Error(`Generated Pi configuration must not be a symlink: ${file}`);
    }
    if (spec.pi.models)
      throw new Error("Configure models in the shared agentDir/models.json, not per session");
    for (const server of Object.values(spec.pi.mcpServers ?? {})) {
      if ("url" in server && server.auth)
        throw new Error(
          "Configure provider-backed MCP authentication in the shared agentDir/mcp.json",
        );
    }
  }
  mkdirSync(dir, { recursive: true });

  // Custom providers, verbatim. pi resolves `apiKey` (env interpolation / conventional env vars).
  if (spec.pi.models) {
    writeFileSync(path.join(dir, "models.json"), JSON.stringify(spec.pi.models, null, 2));
  }

  // settings.json layers `packages` (source strings) and `extensions` (file paths) over the raw
  // settings escape hatch.
  // A bare session passes its extensions on the command line and loads no packages or MCP servers.
  const packages = spec.pi.bare ? undefined : spec.pi.packages;
  const extensions = spec.pi.bare ? undefined : spec.pi.extensions;
  const mcpServers = spec.pi.bare ? undefined : spec.pi.mcpServers;
  if (sharedProfile || spec.pi.settings || packages?.length || extensions?.length) {
    const settings: Record<string, unknown> = { ...spec.pi.settings };
    if (packages?.length) settings.packages = packages;
    if (extensions?.length) settings.extensions = extensions;
    writeFileSync(path.join(dir, "settings.json"), JSON.stringify(settings, null, 2));
  }

  // Native Pi MCP configuration is passed through verbatim.
  if (mcpServers && Object.keys(mcpServers).length > 0) {
    writeFileSync(path.join(dir, "mcp.json"), JSON.stringify({ mcpServers }, null, 2));
  } else if (sharedProfile) {
    rmSync(path.join(dir, "mcp.json"), { force: true });
  }

  // The connection belongs to the session, independently of Pi configuration.
  if (spec.bridge.token) {
    const bridgeDir = path.join(spec.cwd, ".picco");
    const bridgeFile = path.join(bridgeDir, "bridge.json");
    for (const file of [bridgeDir, bridgeFile]) {
      if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink())
        throw new Error(`Generated bridge configuration must not be a symlink: ${file}`);
    }
    mkdirSync(bridgeDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      bridgeFile,
      JSON.stringify(
        { url: spec.bridge.url, token: spec.bridge.token, tools: spec.tools ?? [] },
        null,
        2,
      ),
      { mode: 0o600 },
    );
  }
}

/**
 * Resolve where a mount lands in the sandbox: absent target → the source path; `~` or `~/...` →
 * under the session cwd (the sandbox's HOME).
 */
function resolveMountTarget(cwd: string, mount: SessionMount): string {
  const { source, target } = mount;
  if (!target) return source;
  if (target === "~") return cwd;
  if (target.startsWith("~/")) return path.join(cwd, target.slice(2));
  return target;
}

/**
 * Minimal sandbox environment: PATH + HOME, the session's config dir, bwrap's forwarded host vars,
 * then any per-spawn vars (per-session credentials) winning.
 *
 * HOME is the session cwd: it's the only writable per-session directory, so `~` resolves somewhere
 * real and extensions that write ~/.config or ~/.cache get an ephemeral, session-scoped home
 * instead of a dangling host path. PI_CODING_AGENT_DIR points pi (and the bridge extension) at the
 * selected profile explicitly, so config discovery doesn't hinge on HOME. Git identity survives via
 * GIT_CONFIG_GLOBAL, which points at the host ~/.gitconfig mount (git treats a missing file as
 * empty).
 */
export function buildSpawnEnv(
  options: BwrapOptions,
  cwd: string,
  extra?: Record<string, string>,
): Record<string, string> {
  const env: Record<string, string> = {
    PATH: options.path ?? DEFAULT_PATH,
    HOME: cwd,
    ...(options.tmpDir === "cwd" ? { TMPDIR: cwd } : {}),
    PI_CODING_AGENT_DIR: options.agentDir ?? path.join(cwd, ".pi", "agent"),
    GIT_CONFIG_GLOBAL: `${HOME}/.gitconfig`,
    // Headless sessions have no terminal: a git credential prompt would
    // block on the worker's silent stdin until the turn times out. Fail
    // fast instead ("could not read Username").
    GIT_TERMINAL_PROMPT: "0",
  };
  for (const name of options.env ?? []) {
    const value = process.env[name];
    if (value) env[name] = value;
  }
  if (options.agentDir) {
    if (extra?.PI_CODING_AGENT_DIR !== undefined && extra.PI_CODING_AGENT_DIR !== options.agentDir)
      throw new Error("PI_CODING_AGENT_DIR conflicts with runtime agentDir");
    env.PI_CODING_AGENT_DIR = options.agentDir;
    env.PI_CODING_AGENT_SESSION_DIR = path.join(cwd, "subagents");
  }
  return Object.assign(env, extra);
}

/**
 * Build bubblewrap args for a sandboxed subprocess. The caller appends the command to run (e.g. the
 * worker argv).
 *
 * Secrets are deliberately kept out of these args (argv is world-readable via /proc): the
 * environment goes on the spawn call instead — bwrap forwards its own environment to the child.
 */
export function buildBwrapArgs(cwd: string, mounts: SessionMount[] = []): string[] {
  const mountArgs = mounts.flatMap((mount) => [
    mount.mode === "ro" ? "--ro-bind" : "--bind",
    mount.source,
    resolveMountTarget(cwd, mount),
  ]);
  return [
    // Namespace isolation: unshare everything, then re-share the network (--share-net only has an
    // effect alongside --unshare-all). --unshare-all uses the -try variants for the user and cgroup
    // namespaces, so it works whether bwrap runs via unprivileged user namespaces or setuid.
    "--unshare-all",
    "--share-net",

    // Process isolation
    "--die-with-parent",
    "--new-session",

    // System mounts
    "--dev",
    "/dev",
    "--proc",
    "/proc",

    // Runtime (read-only) — /usr covers node, the pi CLI, and shared libraries.
    "--ro-bind",
    "/usr",
    "/usr",

    // Standard FHS symlinks into /usr (the sandbox root is a bare tmpfs, so
    // the host's /bin → usr/bin etc. don't exist unless recreated; without
    // /lib64 the dynamic linker is unreachable and every binary ENOENTs).
    "--symlink",
    "usr/bin",
    "/bin",
    "--symlink",
    "usr/sbin",
    "/sbin",
    "--symlink",
    "usr/lib",
    "/lib",
    "--symlink",
    "usr/lib64",
    "/lib64",

    // TLS + DNS. /etc/ssl is a hard bind — without a trust store the session can't verify certs to
    // the model API, so fail loudly at spawn. /etc/pki is Fedora-only and /etc/resolv.conf is absent
    // in some container/systemd-resolved setups, so both are best-effort.
    "--ro-bind",
    "/etc/ssl",
    "/etc/ssl",
    "--ro-bind-try",
    "/etc/pki",
    "/etc/pki",
    "--ro-bind-try",
    "/etc/resolv.conf",
    "/etc/resolv.conf",

    // Git config (read-only, skipped if absent)
    "--ro-bind-try",
    `${HOME}/.gitconfig`,
    `${HOME}/.gitconfig`,

    // Workspace (read-write). The worker's pi config lives under
    // {cwd}/.pi, written by the runtime before spawn — the user's ~/.pi
    // is never mounted at all.
    "--bind",
    cwd,
    cwd,

    // Custom + per-spawn mounts
    ...mountArgs,

    // Isolated tmpfs
    "--tmpfs",
    "/tmp",

    // Start inside the workspace
    "--chdir",
    cwd,
  ];
}

/**
 * Build the complete bwrap argv for one session: mounts (custom + skills/ prompts from the spec),
 * then `pi --mode rpc` with CLI flags derived from the resolved pi config. Pure and exported so
 * tests can prove what a spawn would run without spawning (no spec.env value appears here).
 */
export function buildSessionArgs(options: BwrapOptions, spec: SpawnRequest): string[] {
  const mounts = normalizeMounts(options.mounts);
  const agentDir = path.join(spec.cwd, options.agentDir ? ".pi" : ".pi/agent");
  const protectedPaths = [agentDir, path.join(spec.cwd, ".picco")];
  if (options.agentDir) {
    for (const relative of [
      path.relative(options.agentDir, realpathSync(spec.cwd)),
      path.relative(realpathSync(spec.cwd), options.agentDir),
    ]) {
      if (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
        throw new Error("Shared agentDir must be outside the session directory and its ancestors");
    }
    protectedPaths.push(options.agentDir);
  }
  // Skill, prompt, and file-path extension paths that actually exist on the host. A nonexistent
  // path is dropped here so it can't take down the spawn — a --ro-bind of a missing source fails,
  // and a --skill/--prompt-template flag for an unmounted path would point at nothing. Both the
  // mounts below and the CLI flags further down use these filtered lists, so the two never disagree.
  // A Pi built-in named as `builtin:<name>` has no file, so it is kept and not mounted.
  //
  // A file-path extension must be self-contained (a single bundled file, or a directory that
  // carries its own deps) — a mounted file brings no node_modules; mount those separately.
  const skills = (spec.pi.skills ?? []).filter((p) => existsSync(p));
  const prompts = (spec.pi.prompts ?? []).filter((p) => existsSync(p));
  const extensions = (spec.pi.extensions ?? []).filter(
    (p) => p.startsWith("builtin:") || existsSync(p),
  );
  const extensionFiles = extensions.filter((p) => !p.startsWith("builtin:"));

  // Mounted read-only so pi can read them at their host paths inside the sandbox.
  const resourceMounts: SessionMount[] = [...skills, ...prompts, ...extensionFiles].map(
    (source) => ({
      source,
      mode: "ro" as const,
    }),
  );

  for (const mount of [...mounts, ...resourceMounts]) {
    const target = resolveMountTarget(spec.cwd, mount);
    for (const directory of protectedPaths) {
      const configPath = path.relative(target, directory);
      if (
        configPath !== ".." &&
        !configPath.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(configPath)
      ) {
        throw new Error(
          `Mount target ${target} hides generated session configuration at ${directory}; mount only extension-owned subdirectories`,
        );
      }
    }
  }

  // The transcript lives wherever the session asked for it, which may be outside its working
  // directory. Pi writes it from inside the sandbox, so it is mounted read-write, and no other
  // mount may cover it.
  const sessionDir = spec.sessionDir ?? spec.cwd;
  const transcriptMount: SessionMount[] =
    sessionDir === spec.cwd ? [] : [{ source: sessionDir, mode: "rw" }];

  const reserved = [
    ...protectedPaths,
    ...transcriptMount.map((mount) => resolveMountTarget(spec.cwd, mount)),
    ...[...mounts, ...resourceMounts].map((mount) => resolveMountTarget(spec.cwd, mount)),
  ];
  const sessionMounts = spec.mounts ?? [];
  for (const mount of sessionMounts) {
    if (mount.mode !== "ro" && mount.mode !== "rw")
      throw new Error("Session mount mode must be ro or rw");
    const target = resolveMountTarget(spec.cwd, mount);
    if (!path.isAbsolute(mount.source) || !path.isAbsolute(target))
      throw new Error("Session mount sources and targets must resolve to absolute paths");
    if (reserved.some((other) => containsPath(target, other) || containsPath(other, target)))
      throw new Error(`Session mount target ${target} overlaps an existing or protected mount`);
    reserved.push(target);
  }

  if (options.agentDir) mounts.unshift({ source: options.agentDir, mode: "rw" });

  const args = buildBwrapArgs(spec.cwd, [
    ...mounts,
    ...transcriptMount,
    ...sessionMounts,
    ...resourceMounts,
  ]);

  // Build pi --mode rpc CLI args.
  args.push("pi", "--mode", "rpc");

  if (spec.pi.model) args.push("--model", spec.pi.model);
  if (spec.pi.thinking) args.push("--thinking", spec.pi.thinking);
  if (spec.pi.instructions) args.push("--append-system-prompt", spec.pi.instructions);
  if (spec.pi.systemPrompt) args.push("--system-prompt", spec.pi.systemPrompt);
  if (spec.pi.allowedTools?.length) args.push("--tools", spec.pi.allowedTools.join(","));
  if (spec.pi.excludedTools?.length) args.push("--exclude-tools", spec.pi.excludedTools.join(","));

  // Skills and prompts as CLI flags (pi discovers files in the directories). Same filtered lists as
  // the mounts above, so every flagged path is one the sandbox actually has.
  for (const p of skills) args.push("--skill", p);
  for (const p of prompts) args.push("--prompt-template", p);

  // A bare session loads only the extensions named here and keeps its transcript in memory.
  if (spec.pi.bare) {
    for (const p of extensions) args.push("--extension", p);
    args.push(...BARE_ARGS, "--approve", "--no-session");
    return args;
  }

  // Trust project-local resources (extensions, settings) without prompting.
  args.push("--approve");

  // Resume the session's prior conversation unless the kernel asked for a fresh one (reset / new).
  // --continue reopens the most recent transcript in --session-dir; on the first spawn (none yet)
  // pi starts fresh. Omitting it makes pi begin a new session, leaving prior transcripts on disk.
  if (spec.resume !== false) args.push("--continue");

  // Write the transcript flat in the session's directory (which bwrap mounts read-write, so it
  // persists on the host across respawns). pi's default nests it under a mangled encoding of the
  // absolute cwd ({agentDir}/sessions/--<encoded-cwd>--/); that per-cwd namespacing is redundant
  // here. A session may keep its transcript outside its working directory, so the caches and
  // clones the agent leaves behind are not mixed in with the conversation.
  args.push("--session-dir", sessionDir);

  return args;
}

/**
 * Run a command to completion and shape the result the way Runtime.exec promises: trimmed stdout
 * with stderr appended under a [stderr] tag; non-zero exit rejects with stderr as the message, a
 * timeout rejects with a "timed out" error.
 */
async function execCollect(
  file: string,
  args: string[],
  opts: { cwd?: string; env: Record<string, string>; timeoutMs: number },
): Promise<string> {
  try {
    const { stdout, stderr } = await execFileAsync(file, args, {
      cwd: opts.cwd,
      maxBuffer: MAX_OUTPUT_BYTES,
      env: opts.env,
      timeout: opts.timeoutMs,
      killSignal: "SIGTERM",
    });
    let output = stdout.trim();
    if (stderr.trim()) output += `\n[stderr] ${stderr.trim()}`;
    return output;
  } catch (err) {
    const error = err as Error & { killed?: boolean; code?: string | number; stderr?: string };
    // A maxBuffer overflow also kills the child (sets `killed`), so check it first — otherwise an
    // over-large output misreports as a timeout.
    if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
      throw new Error(`Command output exceeded ${MAX_OUTPUT_BYTES} bytes`, { cause: err });
    if (error.killed)
      throw new Error(`Command timed out after ${opts.timeoutMs}ms`, { cause: err });
    throw new Error(error.stderr?.trim() || error.message, { cause: err });
  }
}

/**
 * Wrap a spawned child process in the RuntimeProcess stream contract.
 */
function wrapChild(child: ReturnType<typeof spawn>): RuntimeProcess {
  let exitedFlag = false;
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve, reject) => {
    child.once("exit", (code, signal) => {
      exitedFlag = true;
      resolve({ code, signal });
    });
    child.once("error", (err) => {
      exitedFlag = true;
      reject(err);
    });
  });
  // Death is observed via `exited` by every consumer; avoid an unhandled
  // rejection when nobody has attached yet at failure time.
  exited.catch(() => {});

  return {
    stdin: Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>,
    stdout: Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>,
    stderr: Readable.toWeb(child.stderr!) as ReadableStream<Uint8Array>,
    get alive() {
      return !exitedFlag;
    },
    exited,
    // SIGTERM with SIGKILL escalation after 5s (RPC mode handles signals,
    // not JSONL shutdown).
    async kill() {
      if (exitedFlag) return;
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
      await exited.catch(() => {});
      clearTimeout(timer);
    },
  };
}

/**
 * Check whether a path names a directory itself or anything below it.
 */
function containsPath(directory: string, candidate: string): boolean {
  const relative = path.relative(directory, candidate);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}
