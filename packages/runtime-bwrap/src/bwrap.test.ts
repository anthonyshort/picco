import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  symlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildBwrapArgs,
  buildSessionArgs,
  buildSpawnEnv,
  bwrap,
  writeSessionConfig,
} from "./bwrap.js";
import type { SpawnRequest } from "@picco-agent/core";

const cwd = "/workspace/sessions/telegram/42";

/**
 * The [flag, source, dest] triple for a given source, or undefined.
 */
function bindFor(args: string[], source: string): [string, string, string] | undefined {
  const i = args.findIndex((a, n) => a === source && (args[n - 1] ?? "").endsWith("-bind"));
  return i === -1 ? undefined : [args[i - 1]!, args[i]!, args[i + 1]!];
}

describe("buildBwrapArgs mounts", () => {
  it("mounts at the source path by default", () => {
    const args = buildBwrapArgs(cwd, [{ source: "/repo/node_modules", mode: "ro" }]);
    expect(bindFor(args, "/repo/node_modules")).toEqual([
      "--ro-bind",
      "/repo/node_modules",
      "/repo/node_modules",
    ]);
  });

  it("mounts at an explicit absolute target", () => {
    const args = buildBwrapArgs(cwd, [{ source: "/repo/data", target: "/srv/data", mode: "rw" }]);
    expect(bindFor(args, "/repo/data")).toEqual(["--bind", "/repo/data", "/srv/data"]);
  });

  it("resolves a ~/ target against the session cwd (the sandbox HOME)", () => {
    const args = buildBwrapArgs(cwd, [
      { source: "/repo/agents", target: "~/.pi/agents", mode: "ro" },
    ]);
    expect(bindFor(args, "/repo/agents")).toEqual([
      "--ro-bind",
      "/repo/agents",
      `${cwd}/.pi/agents`,
    ]);
  });
});

describe("buildSpawnEnv", () => {
  afterEach(() => {
    delete process.env.TEST_FORWARDED;
  });

  it("HOME is the session cwd; pi config dir and git identity are wired", () => {
    const env = buildSpawnEnv({}, cwd);
    expect(env.HOME).toBe(cwd);
    expect(env.PI_CODING_AGENT_DIR).toBe(path.join(cwd, ".pi", "agent"));
    expect(env.GIT_CONFIG_GLOBAL).toBe(`${os.homedir()}/.gitconfig`);
    // No terminal in a session: git must fail fast, never prompt.
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
  });

  it("selects the shared profile without changing HOME or child transcript ownership", () => {
    const env = buildSpawnEnv({ agentDir: "/srv/profile" }, cwd);
    expect(env.PI_CODING_AGENT_DIR).toBe("/srv/profile");
    expect(env.HOME).toBe(cwd);
    expect(env.PI_CODING_AGENT_SESSION_DIR).toBe(`${cwd}/subagents`);
    expect(() =>
      buildSpawnEnv({ agentDir: "/srv/profile" }, cwd, { PI_CODING_AGENT_DIR: "/other" }),
    ).toThrow("conflicts");
  });

  it("forwards only the named host env vars that are set", () => {
    process.env.TEST_FORWARDED = "yes";
    const env = buildSpawnEnv({ env: ["TEST_FORWARDED", "TEST_UNSET"] }, cwd);
    expect(env.TEST_FORWARDED).toBe("yes");
    expect("TEST_UNSET" in env).toBe(false);
  });

  it("defaults TMPDIR to the working directory when configured", () => {
    expect(buildSpawnEnv({}, cwd)).not.toHaveProperty("TMPDIR");
    expect(buildSpawnEnv({ tmpDir: "cwd" }, cwd).TMPDIR).toBe(cwd);
    const other = "/workspace/sessions/telegram/43";
    expect(buildSpawnEnv({ tmpDir: "cwd" }, other).TMPDIR).toBe(other);
  });

  it("lets forwarded TMPDIR and per-spawn values override the runtime default", () => {
    const previous = process.env.TMPDIR;
    process.env.TMPDIR = "/forwarded";
    try {
      expect(buildSpawnEnv({ tmpDir: "cwd" }, cwd).TMPDIR).toBe(cwd);
      const options = { tmpDir: "cwd" as const, env: ["TMPDIR"] };
      expect(buildSpawnEnv(options, cwd).TMPDIR).toBe("/forwarded");
      expect(buildSpawnEnv(options, cwd, { TMPDIR: "/explicit" }).TMPDIR).toBe("/explicit");
    } finally {
      if (previous === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previous;
    }
  });

  it("per-spawn vars win over forwarded and default vars", () => {
    process.env.TEST_FORWARDED = "host";
    const env = buildSpawnEnv({ env: ["TEST_FORWARDED"] }, cwd, {
      TEST_FORWARDED: "session",
      HOME: "/elsewhere",
    });
    expect(env.TEST_FORWARDED).toBe("session");
    expect(env.HOME).toBe("/elsewhere");
  });
});

describe("buildSessionArgs", () => {
  let sessionCwd: string;

  afterEach(() => {
    if (sessionCwd) rmSync(sessionCwd, { recursive: true, force: true });
  });

  function spec(over: Partial<SpawnRequest> = {}): SpawnRequest {
    sessionCwd = mkdtempSync(path.join(os.tmpdir(), "bwrap-spec-"));
    return {
      ref: { source: "telegram", key: "42" },
      cwd: sessionCwd,
      env: {},
      pi: {},
      bridge: { url: "http://127.0.0.1:4321/call" },
      ...over,
    };
  }

  it("adds only the current session's mounts, independently of configured mounts", () => {
    const opts = { mounts: ["/shared"] };
    const scoped = spec({
      mounts: [
        { source: "/host/repo", mode: "rw" },
        { source: "/host/reference", target: "~/reference", mode: "ro" },
      ],
    });
    const args = buildSessionArgs(opts, scoped);
    expect(bindFor(args, "/host/repo")).toEqual(["--bind", "/host/repo", "/host/repo"]);
    expect(bindFor(args, "/host/reference")).toEqual([
      "--ro-bind",
      "/host/reference",
      path.join(scoped.cwd, "reference"),
    ]);
    const plain = buildSessionArgs(opts, { ...scoped, mounts: [] });
    expect(bindFor(plain, "/shared")).toBeDefined();
    expect(bindFor(plain, "/host/repo")).toBeUndefined();
    expect(bindFor(plain, "/host/reference")).toBeUndefined();
  });

  it.each(["~/.picco", "~/.picco/bridge.json", "~/.pi/agent", "/shared", "/shared/child"])(
    "rejects an extra mount over an existing or protected mount at %s",
    (target) => {
      const scoped = spec({ mounts: [{ source: "/workspace", target, mode: "rw" }] });
      expect(() => buildSessionArgs({ mounts: ["/shared"] }, scoped)).toThrow(
        "overlaps an existing or protected mount",
      );
    },
  );

  it("mounts only the selected shared profile and protects both configuration layers", () => {
    const s = spec();
    const args = buildSessionArgs({ agentDir: "/srv/profile" }, s);
    expect(bindFor(args, "/srv/profile")).toEqual(["--bind", "/srv/profile", "/srv/profile"]);
    for (const target of ["~/.pi", "~/.picco", "/srv", "/srv/profile"]) {
      expect(() =>
        buildSessionArgs(
          { agentDir: "/srv/profile", mounts: [{ source: "/other", target, mode: "rw" }] },
          s,
        ),
      ).toThrow("hides generated session configuration");
    }
    expect(() => buildSessionArgs({ agentDir: s.cwd }, s)).toThrow("outside the session directory");
  });

  it("rejects resource mounts covering the profile but allows its resource subdirectories", () => {
    const s = spec(),
      root = s.cwd,
      agentDir = path.join(root, "profile");
    s.cwd = path.join(root, "worker");
    const skills = path.join(agentDir, "skills");
    mkdirSync(s.cwd);
    mkdirSync(skills, { recursive: true });
    for (const key of ["skills", "prompts", "extensions"] as const) {
      for (const resource of [agentDir, root]) {
        expect(() => buildSessionArgs({ agentDir }, { ...s, pi: { [key]: [resource] } })).toThrow(
          "hides generated session configuration",
        );
      }
    }
    const args = buildSessionArgs({ agentDir }, { ...s, pi: { skills: [skills] } });
    expect(bindFor(args, agentDir)?.[0]).toBe("--bind");
    expect(bindFor(args, skills)?.[0]).toBe("--ro-bind");
  });

  it("binds extra mounts read-only", () => {
    const args = buildSessionArgs({ mounts: [{ source: "/ws/node_modules", mode: "ro" }] }, spec());
    expect(bindFor(args, "/ws/node_modules")).toEqual([
      "--ro-bind",
      "/ws/node_modules",
      "/ws/node_modules",
    ]);
  });

  it("keeps explicit package mounts after the writable shared profile", () => {
    const agentDir = "/srv/profile";
    const packages = `${agentDir}/npm/node_modules`;
    const args = buildSessionArgs({ agentDir, mounts: [{ source: packages, mode: "ro" }] }, spec());
    expect(bindFor(args, agentDir)).toEqual(["--bind", agentDir, agentDir]);
    expect(bindFor(args, packages)).toEqual(["--ro-bind", packages, packages]);
    expect(args.indexOf(packages)).toBeGreaterThan(args.indexOf(agentDir));
  });

  it("rejects mounts hiding Pi configuration or the bridge connection", () => {
    const s = spec();
    for (const target of ["~/.pi", "~/.pi/agent", "~/.picco"]) {
      expect(() =>
        buildSessionArgs({ mounts: [{ source: "/ws/shared", target, mode: "rw" }] }, s),
      ).toThrow("mount only extension-owned subdirectories");
    }
  });

  it("allows mounts inside Pi's generated configuration directory", () => {
    const args = buildSessionArgs(
      {
        mounts: [
          {
            source: "/ws/memory",
            target: "~/.pi/agent/pi-hermes-memory",
            mode: "rw",
          },
        ],
      },
      spec(),
    );

    expect(bindFor(args, "/ws/memory")).toEqual([
      "--bind",
      "/ws/memory",
      `${sessionCwd}/.pi/agent/pi-hermes-memory`,
    ]);
  });

  it("binds skill and prompt directories read-only", () => {
    const s = spec();
    const skills = path.join(s.cwd, "skills");
    mkdirSync(skills, { recursive: true });
    s.pi = { skills: [skills] };

    const args = buildSessionArgs({}, s);

    expect(bindFor(args, realpathSync(skills))).toEqual([
      "--ro-bind",
      realpathSync(skills),
      realpathSync(skills),
    ]);
  });

  it("binds file-path extensions read-only", () => {
    const s = spec();
    const bundle = path.join(s.cwd, "bridge.js");
    writeFileSync(bundle, "// extension bundle");
    s.pi = { extensions: [bundle] };

    const args = buildSessionArgs({}, s);

    expect(bindFor(args, realpathSync(bundle))).toEqual([
      "--ro-bind",
      realpathSync(bundle),
      realpathSync(bundle),
    ]);
  });

  it("starts pi in RPC mode with the correct flags", () => {
    const s = spec({
      pi: {
        model: "anthropic/claude-sonnet-4-5",
        thinking: "high",
        instructions: "You are a test agent.",
      },
    });
    const args = buildSessionArgs({}, s);

    // Find where pi is invoked
    const piIndex = args.indexOf("pi");
    expect(piIndex).toBeGreaterThan(0);
    expect(args[piIndex + 1]).toBe("--mode");
    expect(args[piIndex + 2]).toBe("rpc");
    expect(args).toContain("--model");
    expect(args).toContain("anthropic/claude-sonnet-4-5");
    expect(args).toContain("--thinking");
    expect(args).toContain("high");
    expect(args).toContain("--append-system-prompt");
    expect(args).toContain("You are a test agent.");
    expect(args).toContain("--approve");
  });

  it("passes skill and prompt paths as CLI flags", () => {
    const s = spec();
    const skills = path.join(s.cwd, "skills");
    const prompts = path.join(s.cwd, "prompts");
    mkdirSync(skills, { recursive: true });
    mkdirSync(prompts, { recursive: true });
    s.pi = { skills: [skills], prompts: [prompts] };

    const args = buildSessionArgs({}, s);

    expect(args).toContain("--skill");
    const skillIdx = args.indexOf("--skill");
    expect(args[skillIdx + 1]).toBe(skills);
    expect(args).toContain("--prompt-template");
    const promptIdx = args.indexOf("--prompt-template");
    expect(args[promptIdx + 1]).toBe(prompts);
  });

  it("drops a nonexistent skill from both the mounts and the CLI flags", () => {
    const s = spec();
    const real = path.join(s.cwd, "skills");
    mkdirSync(real, { recursive: true });
    const missing = path.join(s.cwd, "ghost-skills");
    s.pi = { skills: [real, missing] };

    const args = buildSessionArgs({}, s);
    const joined = args.join(" ");

    // The real skill is mounted and flagged; the missing one appears nowhere.
    expect(bindFor(args, real)).toEqual(["--ro-bind", real, real]);
    expect(joined).toContain(`--skill ${real}`);
    expect(joined).not.toContain(missing);
  });

  it("starts a bare session with its mounted extensions and no saved transcript", () => {
    const s = spec();
    const bundle = path.join(s.cwd, "bridge.js");
    writeFileSync(bundle, "// extension bundle");
    s.pi = { bare: true, model: "fake/fake-1", extensions: ["builtin:llama.cpp", bundle] };

    const args = buildSessionArgs({}, s);

    expect(bindFor(args, realpathSync(bundle))).toEqual([
      "--ro-bind",
      realpathSync(bundle),
      realpathSync(bundle),
    ]);
    // A Pi built-in has no file to mount.
    expect(bindFor(args, "builtin:llama.cpp")).toBeUndefined();
    expect(args.slice(args.indexOf("pi"))).toEqual([
      "pi",
      "--mode",
      "rpc",
      "--model",
      "fake/fake-1",
      "--extension",
      "builtin:llama.cpp",
      "--extension",
      bundle,
      "--no-context-files",
      "--no-extensions",
      "--no-skills",
      "--no-prompt-templates",
      "--offline",
      "--approve",
      "--no-session",
    ]);
  });

  it("keeps discovery and the saved transcript by default", () => {
    const s = spec();
    const args = buildSessionArgs({}, s);
    const piArgs = args.slice(args.indexOf("pi"));
    expect(piArgs.filter((arg) => arg.startsWith("--no-") || arg === "--offline")).toEqual([]);
    expect(piArgs).toContain("--continue");
    expect(piArgs[piArgs.indexOf("--session-dir") + 1]).toBe(s.cwd);
  });

  it("writes the transcript to the session directory when the host asks for one", () => {
    const s = spec({ sessionDir: "/srv/sessions/42" });
    const args = buildSessionArgs({}, s);
    const piArgs = args.slice(args.indexOf("pi"));
    expect(piArgs[piArgs.indexOf("--session-dir") + 1]).toBe("/srv/sessions/42");
    // Pi writes it from inside the sandbox, so the directory is mounted read-write.
    expect(bindFor(args, "/srv/sessions/42")).toEqual([
      "--bind",
      "/srv/sessions/42",
      "/srv/sessions/42",
    ]);
  });

  it("keeps the transcript in the working directory unless a session directory is given", () => {
    const s = spec();
    const args = buildSessionArgs({}, s);
    const piArgs = args.slice(args.indexOf("pi"));
    expect(piArgs[piArgs.indexOf("--session-dir") + 1]).toBe(s.cwd);
    expect(bindFor(args, s.cwd)).toEqual(["--bind", s.cwd, s.cwd]);
  });

  it("refuses a session mount that overlaps the transcript directory", () => {
    const s = spec({ sessionDir: "/srv/sessions/42" });
    expect(() =>
      buildSessionArgs({}, { ...s, mounts: [{ source: "/srv/sessions/42/cache", mode: "rw" }] }),
    ).toThrow("overlaps an existing or protected mount");
  });

  it("no spec.env value ever appears in the built argv", () => {
    const s = spec({
      env: { GH_TOKEN: "tok-sekret-9000", ANTHROPIC_API_KEY: "sk-live-secret" },
      pi: { model: "anthropic/claude-sonnet-4-5" },
    });

    const joined = buildSessionArgs({}, s).join(" ");

    expect(joined).not.toContain("tok-sekret-9000");
    expect(joined).not.toContain("sk-live-secret");
  });
});

describe("writeSessionConfig", () => {
  let dir: string;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  function specWith(over: Partial<SpawnRequest> = {}): SpawnRequest {
    return {
      ref: { source: "telegram", key: "42" },
      cwd: dir,
      env: {},
      pi: {},
      bridge: { url: "http://127.0.0.1:4321/call", token: "tok-abc" },
      ...over,
    };
  }

  it.each([".", "settings.json", "mcp.json"])(
    "rejects generated configuration symlink %s before changing shared files",
    (entry) => {
      dir = mkdtempSync(path.join(os.tmpdir(), "bwrap-alias-"));
      const root = dir;
      const profile = path.join(root, "profile"),
        project = path.join(root, "worker/.pi");
      mkdirSync(profile);
      mkdirSync(entry === "." ? path.dirname(project) : project, { recursive: true });
      for (const name of ["settings.json", "mcp.json"])
        writeFileSync(path.join(profile, name), "preserve");
      symlinkSync(entry === "." ? profile : path.join(profile, entry), path.join(project, entry));
      expect(() =>
        writeSessionConfig(specWith({ cwd: path.dirname(project), pi: {} }), project, true),
      ).toThrow("symlink");
      for (const name of ["settings.json", "mcp.json"])
        expect(readFileSync(path.join(profile, name), "utf8")).toBe("preserve");
    },
  );

  it.each([".picco", ".picco/bridge.json"])(
    "rejects a symbolic link at %s when resuming in the same directory",
    (entry) => {
      dir = mkdtempSync(path.join(os.tmpdir(), "bwrap-bridge-"));
      const existing = path.join(dir, "existing");
      mkdirSync(existing);
      const marker = path.join(existing, "bridge.json");
      writeFileSync(marker, "preserve");
      if (entry.endsWith("bridge.json")) mkdirSync(path.join(dir, ".picco"));
      symlinkSync(entry === ".picco" ? existing : marker, path.join(dir, entry));
      expect(() => writeSessionConfig(specWith(), path.join(dir, ".pi", "agent"))).toThrow(
        "Generated bridge configuration must not be a symlink",
      );
      expect(readFileSync(marker, "utf8")).toBe("preserve");
    },
  );

  it("keeps shared-profile overrides local and rejects profile-only configuration", () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "bwrap-write-"));
    const project = path.join(dir, ".pi");
    const spec = specWith({
      pi: { extensions: ["/bridge.js"], mcpServers: { probe: { url: "http://localhost/mcp" } } },
    });
    writeSessionConfig(spec, project, true);
    expect(JSON.parse(readFileSync(path.join(project, "settings.json"), "utf8"))).toEqual({
      extensions: ["/bridge.js"],
    });
    expect(JSON.parse(readFileSync(path.join(project, "mcp.json"), "utf8"))).toEqual({
      mcpServers: spec.pi.mcpServers,
    });
    writeSessionConfig(specWith({ pi: {} }), project, true);
    expect(() => readFileSync(path.join(project, "mcp.json"))).toThrow();
    expect(JSON.parse(readFileSync(path.join(project, "settings.json"), "utf8"))).toEqual({});
    expect(() => writeSessionConfig(specWith({ pi: { models: {} } }), project, true)).toThrow(
      "shared agentDir/models.json",
    );
    expect(() =>
      writeSessionConfig(
        specWith({
          pi: {
            mcpServers: { private: { url: "http://localhost/mcp", auth: { provider: "fake" } } },
          },
        }),
        project,
        true,
      ),
    ).toThrow("shared agentDir/mcp.json");
  });

  it("writes no packages, extensions or MCP servers for a bare session", () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "bwrap-write-"));
    const project = path.join(dir, ".pi");
    writeSessionConfig(
      specWith({
        pi: {
          bare: true,
          packages: ["npm:context-mode@1.2.0"],
          extensions: ["/bridge.js"],
          mcpServers: { probe: { url: "http://localhost/mcp" } },
        },
      }),
      project,
      true,
    );
    expect(JSON.parse(readFileSync(path.join(project, "settings.json"), "utf8"))).toEqual({});
    expect(() => readFileSync(path.join(project, "mcp.json"))).toThrow();
  });

  it("writes each config file from the spec, including the bearer token in bridge.json", () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "bwrap-write-"));
    writeSessionConfig(
      specWith({
        bridge: { url: "http://127.0.0.1:4321/call", token: "sk-secret" },
        pi: {
          models: { providers: { fake: { apiKey: "$FAKE_KEY" } } },
          packages: ["npm:context-mode@1.2.0"],
          mcpServers: { deepwiki: { url: "https://mcp.deepwiki.com/mcp" } },
        },
      }),
      path.join(dir, ".pi/agent"),
    );

    const read = (f: string) => JSON.parse(readFileSync(path.join(dir, ".pi/agent", f), "utf-8"));
    expect(read("models.json")).toEqual({ providers: { fake: { apiKey: "$FAKE_KEY" } } });
    expect(read("settings.json")).toEqual({ packages: ["npm:context-mode@1.2.0"] });
    expect(read("mcp.json")).toEqual({
      mcpServers: { deepwiki: { url: "https://mcp.deepwiki.com/mcp" } },
    });
    expect(statSync(path.join(dir, ".picco/bridge.json")).mode & 0o777).toBe(0o600);
    expect(() => read("bridge.json")).toThrow();
    expect(JSON.parse(readFileSync(path.join(dir, ".picco/bridge.json"), "utf-8")).token).toBe(
      "sk-secret",
    );
  });
});

describe("bwrap sessionAgentDir", () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  /**
   * A shared profile, a session directory and a session profile side by side.
   */
  function layout() {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "session-profile-")));
    roots.push(root);
    const dirs = {
      agentDir: path.join(root, "shared"),
      session: path.join(root, "session"),
      profile: path.join(root, "profile"),
      linked: path.join(root, "linked"),
    };
    for (const dir of Object.values(dirs)) mkdirSync(dir);
    writeFileSync(path.join(dirs.linked, "settings.json"), "{}");
    symlinkSync(path.join(dirs.linked, "settings.json"), path.join(dirs.agentDir, "settings.json"));
    return dirs;
  }

  function request(sessionCwd: string, overrides: Partial<SpawnRequest> = {}): SpawnRequest {
    return {
      ref: { source: "test", key: "profile" },
      cwd: sessionCwd,
      pi: {},
      env: {},
      bridge: { url: "http://localhost/call", token: "" },
      ...overrides,
    };
  }

  it("requires agentDir", () => {
    expect(() => bwrap({ sessionAgentDir: { shared: [], create: () => "/x" } })).toThrow(
      "requires agentDir",
    );
  });

  it.each(["", ".", "..", "a/b", "/etc"])("rejects the shared entry name %j", (name) => {
    const { agentDir } = layout();
    expect(() =>
      bwrap({ agentDir, sessionAgentDir: { shared: [name], create: () => "/x" } }),
    ).toThrow("single file or directory name");
  });

  it("rejects a profile that overlaps the shared one", async () => {
    const { agentDir, session } = layout();
    const runtime = bwrap({ agentDir, sessionAgentDir: { shared: [], create: () => agentDir } });
    await expect(runtime.spawn(request(session))).rejects.toThrow("separate from the shared");
  });

  it.each(["agentDir", "linked"] as const)(
    "rejects writable mounts reaching the %s directory",
    async (reached) => {
      const dirs = layout();
      const sessionAgentDir = { shared: ["settings.json"], create: () => dirs.profile };
      const options = { agentDir: dirs.agentDir, sessionAgentDir };
      const mount = { source: dirs[reached], target: "/data", mode: "rw" as const };
      for (const spawn of [
        bwrap({ ...options, mounts: [mount] }).spawn(request(dirs.session)),
        bwrap(options).spawn(request(dirs.session, { mounts: [mount] })),
        bwrap(options).spawn(request(dirs.session, { sessionDir: dirs[reached] })),
        bwrap({ ...options, mounts: [mount] }).exec({
          cwd: dirs.session,
          command: "true",
          timeoutMs: 1000,
        }),
      ])
        await expect(spawn).rejects.toThrow("would expose the shared agentDir");
    },
  );

  it("rejects a link left where a shared entry is mounted", async () => {
    const { agentDir, session, profile, linked } = layout();
    symlinkSync(linked, path.join(profile, "settings.json"));
    const runtime = bwrap({
      agentDir,
      sessionAgentDir: { shared: ["settings.json"], create: () => profile },
    });
    await expect(runtime.spawn(request(session))).rejects.toThrow("must not be a symlink");
  });
});
