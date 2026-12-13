import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createConfigFile, MAX_BYTES, versionOf } from "../src/config-file.mjs";
import { loadConfig } from "../src/config.mjs";

/** A container that restarts on request; `crashes` makes the next starts die after a moment. */
function fakeDocker({ checkExit = 0, checkOutput = "", crashes = 0, swapCandidate = "" } = {}) {
  const docker = {
    starts: 0,
    restarts: 0,
    crashes,
    execs: [],
    state: "running",
    user: "",
    startedAt: "t0",
    async inspect() {
      if (docker.dying && Date.now() > docker.dying) {
        docker.dying = 0;
        docker.startedAt = `t${++docker.starts}`;
      }
      return { id: "c1", state: docker.state, startedAt: docker.startedAt, user: docker.user };
    },
    async restart() {
      docker.restarts++;
      docker.startedAt = `t${++docker.starts}`;
      if (docker.crashes > 0) {
        docker.crashes--;
        docker.dying = Date.now() + 10;
      }
    },
    async exec(container, command) {
      const file = command.find((arg) => /\/\.[0-9a-f]+-settings\.py$/.test(arg));
      docker.execs.push({ command, candidate: file });
      if (file) {
        const local = path.join(docker.dir, file.replace(/^\/data\//, ""));
        docker.candidateSeen = fs.readFileSync(local, "utf8");
        if (swapCandidate) {
          fs.rmSync(local, { force: true });
          fs.symlinkSync(swapCandidate, local);
        }
      }
      return { exitCode: checkExit, output: checkOutput };
    },
    async logs() {
      return "Traceback: boom\n";
    },
  };
  return docker;
}

function setup(options = {}, initial = "DEBUG = False\n") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "config-file-"));
  const file = options.file || "settings.py";
  if (initial !== null) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), initial);
  }
  const docker = fakeDocker(options);
  docker.user = options.user || "";
  docker.dir = dir;
  const config = createConfigFile({
    dir,
    file,
    owner: options.owner,
    containerDir: "/data",
    check: options.noCheck ? [] : ["python", "check.py", "{file}"],
    docker,
    container: "app",
    reachable: async () => true,
    pollMs: 5,
    settleMs: 40,
    timeoutMs: 3000,
  });
  return {
    dir,
    docker,
    config,
    read: () => fs.readFileSync(path.join(dir, file), "utf8"),
  };
}

async function settled(config) {
  for (let i = 0; i < 400; i++) {
    if (!["checking", "restarting", "restoring"].includes(config.status().state)) {
      return config.status();
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("never settled");
}

test("reads the file with a version that changes with its content", async () => {
  const { config } = setup();
  const data = await config.read();
  assert.deepEqual(data, {
    file: "settings.py",
    content: "DEBUG = False\n",
    exists: true,
    version: versionOf("DEBUG = False\n"),
  });
  const missing = setup({}, null).config;
  assert.deepEqual(await missing.read(), {
    file: "settings.py",
    content: "",
    exists: false,
    version: "",
  });
});

test("a save based on an older version is refused", async () => {
  const { config, read } = setup();
  await assert.rejects(config.save({ content: "X = 1\n", version: versionOf("old") }), {
    code: "changed",
  });
  assert.equal(read(), "DEBUG = False\n");
});

test("only one same-version writer validates, restarts and owns the job", async () => {
  const { config, docker, read } = setup();
  const version = versionOf(read());
  const first = config.save({ content: "first", version });
  await assert.rejects(config.save({ content: "second", version }), { code: "busy" });
  const saved = await first;
  assert.ok(saved.id);
  assert.equal((await settled(config)).id, saved.id);
  assert.equal(docker.execs.length, 1);
  assert.equal(docker.restarts, 1);
  assert.equal(read(), "first");
});

test("a direct edit during validation wins, and a stopped app cannot skip a check", async () => {
  const { config, docker, dir, read } = setup();
  const candidate = { content: "new", version: versionOf(read()) };
  docker.state = "exited";
  await assert.rejects(config.save(candidate), { code: "check-unavailable" });
  docker.state = "running";
  docker.exec = async () => {
    throw new Error("deadline exceeded");
  };
  await assert.rejects(config.save(candidate), { code: "check-unavailable" });
  assert.equal(read(), "DEBUG = False\n");
  assert.deepEqual(fs.readdirSync(dir), ["settings.py"]);
  docker.exec = async () => {
    fs.writeFileSync(path.join(dir, "settings.py"), "external");
    return { exitCode: 0, output: "" };
  };
  await assert.rejects(config.save(candidate), { code: "changed" });
  assert.equal(read(), "external");
  assert.equal(docker.restarts, 0);
  assert.equal(config.busy(), false);
});

test("malformed check or readiness commands cannot silently disable validation", () => {
  for (const key of ["BRIDGE_CONFIG_CHECK", "BRIDGE_CONFIG_READY"]) {
    for (const value of ["not json", "null", "{}", '[""]', "[false]"]) {
      assert.throws(() => loadConfig({ [key]: value }), new RegExp(key));
    }
  }
});

test("an invalid target appearing during validation releases the reservation", async (t) => {
  const { config, docker, dir, read } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const candidate = { content: "new", version: versionOf(read()) };
  docker.exec = async () => {
    fs.renameSync(path.join(dir, "settings.py"), path.join(dir, "external"));
    fs.symlinkSync("external", path.join(dir, "settings.py"));
    return { exitCode: 0, output: "" };
  };
  await assert.rejects(config.save(candidate), { code: "not-a-file" });
  assert.equal(config.busy(), false);
  assert.equal(read(), "DEBUG = False\n");
  assert.equal(docker.restarts, 0);
});

test("a failed check leaves the file and the app alone and says why", async () => {
  const { config, docker, dir, read } = setup({
    checkExit: 1,
    checkOutput: "line 1: invalid syntax\n",
  });
  const result = await config.save({ content: "DEBUG = (\n", version: versionOf(read()) });
  assert.deepEqual(result, { ok: false, problem: "line 1: invalid syntax" });
  assert.equal(read(), "DEBUG = False\n");
  assert.equal(docker.restarts, 0);
  assert.equal(docker.candidateSeen, "DEBUG = (\n", "the check saw the new text");
  assert.deepEqual(docker.execs[0].command.slice(0, 2), ["python", "check.py"]);
  assert.match(docker.execs[0].command[2], /^\/data\/\.[0-9a-f]+-settings\.py$/);
  assert.equal(
    fs.readdirSync(dir).some((entry) => /^\.[0-9a-f]+-settings\.py$/.test(entry)),
    false,
    "no check candidate left behind",
  );
  assert.equal(config.status().state, "idle");
});

test("a check candidate swapped for a symlink is removed, never followed", async () => {
  const outside = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "check-target-")), "target");
  fs.writeFileSync(outside, "keep");
  const { config, read } = setup({ swapCandidate: outside });
  const result = await config.save({
    content: "DEBUG = True\n",
    version: versionOf(read()),
  });
  assert.equal(result.ok, true);
  await settled(config);
  assert.equal(fs.readFileSync(outside, "utf8"), "keep", "the symlink target is untouched");
});

test("a good file is saved, the app restarted, and the check's notes passed on", async () => {
  const { config, docker, read } = setup({ checkOutput: "PASSWORD_LOGIN is kept\n" });
  const result = await config.save({ content: "DEBUG = True\n", version: versionOf(read()) });
  assert.equal(result.ok, true);
  assert.equal(result.notes, "PASSWORD_LOGIN is kept");
  assert.equal(read(), "DEBUG = True\n");
  await assert.rejects(config.save({ content: "X = 2\n", version: result.version }), {
    code: "busy",
  });
  const status = await settled(config);
  assert.equal(status.state, "applied");
  assert.equal(docker.restarts, 1);
});

test("an unresolved named user cannot leave a private root-owned settings file", async () => {
  const { config, dir, docker } = setup({ noCheck: true, user: "app" }, null);
  docker.state = "exited";
  await assert.rejects(config.save({ content: "X = 1\n", version: "" }), {
    code: "config-owner",
  });
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.equal(docker.restarts, 0);
});

const needsRoot = { skip: process.getuid() !== 0 && "requires chown to another user" };

test(
  "a private new or legacy root-owned file is readable by the non-root app",
  needsRoot,
  async () => {
    const user = { uid: 1234, gid: 1235 };
    for (const initial of [null, "DEBUG = False\n"]) {
      const { config, dir, docker } = setup({ user: "app" }, initial);
      const file = path.join(dir, "settings.py");
      fs.chmodSync(dir, 0o755);
      if (initial) fs.chmodSync(file, 0o600);
      const inspect = docker.inspect;
      docker.inspect = async () => ({ ...(await inspect()), pid: 42 });
      docker.processUser = async () => user;
      docker.exec = async (_container, command) => {
        const candidate = path.join(dir, path.basename(command.at(-1)));
        assert.equal(execFileSync("cat", [candidate], { ...user, encoding: "utf8" }), "X = 1\n");
        return { exitCode: 0, output: "" };
      };
      await config.save({ content: "X = 1\n", version: versionOf(initial) });
      const stat = fs.statSync(file);
      assert.equal(stat.uid, user.uid);
      assert.equal(stat.gid, user.gid);
      assert.equal(stat.mode & 0o777, 0o600);
      assert.equal(execFileSync("cat", [file], { ...user, encoding: "utf8" }), "X = 1\n");
      assert.equal((await settled(config)).state, "applied");
    }
  },
);

test(
  "DSM mode-zero settings stay private and readable on save and rollback",
  needsRoot,
  async (t) => {
    const user = { uid: 1234, gid: 1235 };
    for (const crashes of [0, 1]) {
      const { config, dir, read } = setup({ user: "1234:1235", crashes });
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const file = path.join(dir, "settings.py");
      fs.chmodSync(dir, 0o755);
      fs.chmodSync(file, 0);
      const original = read();
      await config.save({ content: "updated", version: versionOf(original) });
      assert.equal((await settled(config)).state, crashes ? "restored" : "applied");
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      assert.equal(
        execFileSync("cat", [file], { ...user, encoding: "utf8" }),
        crashes ? original : "updated",
      );
    }
  },
);

test(
  "an explicit file owner works for a root launcher; rollback restores the original metadata",
  needsRoot,
  async () => {
    const { config, dir, read } = setup({ owner: "1234:1235", user: "0:0", crashes: 1 });
    const file = path.join(dir, "settings.py");
    fs.chmodSync(dir, 0o755);
    fs.chmodSync(file, 0o640);
    await config.save({ content: "X = 1\n", version: versionOf(read()) });
    assert.equal(
      execFileSync("cat", [file], { uid: 1234, gid: 1235, encoding: "utf8" }),
      "X = 1\n",
    );
    assert.equal((await settled(config)).state, "restored");
    assert.equal(read(), "DEBUG = False\n");
    const stat = fs.statSync(file);
    assert.equal(stat.uid, 0);
    assert.equal(stat.mode & 0o777, 0o640);
  },
);

test("if the app does not stay up, the previous file comes back and the app restarts", async () => {
  const { config, docker, read } = setup({ crashes: 1 });
  const result = await config.save({ content: "DATABASES = {}\n", version: versionOf(read()) });
  assert.equal(result.ok, true);
  const status = await settled(config);
  assert.equal(status.state, "restored");
  assert.equal(status.log, "Traceback: boom");
  assert.equal(read(), "DEBUG = False\n");
  assert.equal(docker.restarts, 2);
});

test("a file that did not exist before is removed again when the app fails with it", async () => {
  const { config, dir } = setup({ crashes: 1, noCheck: true }, null);
  await config.save({ content: "BROKEN = 1\n", version: "" });
  assert.equal((await settled(config)).state, "restored");
  assert.equal(fs.existsSync(path.join(dir, "settings.py")), false);
});

test("an app that does not come back even with the old file is reported", async () => {
  const { config } = setup({ crashes: 2 });
  await config.save({ content: "X = 1\n", version: versionOf("DEBUG = False\n") });
  assert.equal((await settled(config)).state, "failed");
});

test("refuses symlinks and files that are too large", async () => {
  const { config, dir } = setup({}, null);
  fs.symlinkSync("/etc/passwd", path.join(dir, "settings.py"));
  await assert.rejects(config.read(), { code: "not-a-file" });
  const other = setup().config;
  await assert.rejects(
    other.save({ content: "x".repeat(300 * 1024), version: versionOf("DEBUG = False\n") }),
    { code: "too-large" },
  );
  const large = setup();
  fs.writeFileSync(path.join(large.dir, "settings.py"), "x".repeat(MAX_BYTES + 1));
  await assert.rejects(large.config.read(), { code: "too-large" });
  await assert.rejects(other.save({ content: 1, version: "" }), { code: "invalid" });
});

test("a symlinked parent cannot take the settings file outside the data folder", async () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "config-outside-"));
  fs.writeFileSync(path.join(outside, "settings.py"), "OUTSIDE = True\n");
  const { config, dir } = setup({ file: "nested/settings.py" }, null);
  fs.symlinkSync(outside, path.join(dir, "nested"));
  await assert.rejects(config.read(), { code: "not-a-file" });
  await assert.rejects(
    config.save({ content: "X = 1\n", version: versionOf("OUTSIDE = True\n") }),
    { code: "not-a-file" },
  );
  assert.equal(fs.readFileSync(path.join(outside, "settings.py"), "utf8"), "OUTSIDE = True\n");
});

test("a symlink at the old temporary name cannot redirect a save", async () => {
  const { config, dir, read } = setup({ noCheck: true });
  const victim = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "config-victim-")), "file");
  fs.writeFileSync(victim, "keep\n");
  fs.symlinkSync(victim, path.join(dir, `.settings.py.bridge-${process.pid}`));
  await config.save({ content: "DEBUG = True\n", version: versionOf(read()) });
  await settled(config);
  assert.equal(fs.readFileSync(victim, "utf8"), "keep\n");
  assert.equal(
    fs.readdirSync(dir).some((entry) => /^\.settings\.py\.bridge-[0-9a-f]{16}$/.test(entry)),
    false,
    "no temporary file left behind",
  );
});

test("with a ready command, an app that only shows a maintenance page is not up yet", async () => {
  const { dir, docker, read } = setup({ noCheck: true });
  let maintenance = true;
  const readyCalls = [];
  docker.exec = async (container, command) => {
    readyCalls.push(command);
    return { exitCode: maintenance ? 1 : 0, output: "" };
  };
  const config = createConfigFile({
    dir,
    file: "settings.py",
    ready: ["python", "ready.py"],
    docker,
    container: "app",
    reachable: async () => true,
    pollMs: 5,
    settleMs: 30,
    timeoutMs: 3000,
  });
  await config.save({ content: "X = 1\n", version: versionOf(read()) });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(config.status().state, "restarting", "still setting up");
  maintenance = false;
  assert.equal((await settled(config)).state, "applied");
  assert.deepEqual(readyCalls[0], ["python", "ready.py"]);
});

/** The same file and app, as seen by a bridge started afresh. */
function restartedBridge(dir, docker, stateFile) {
  return createConfigFile({
    dir,
    file: "settings.py",
    docker,
    container: "app",
    reachable: async () => true,
    pollMs: 5,
    settleMs: 40,
    timeoutMs: 3000,
    stateFile,
  });
}

test("an unwritable journal prevents replacement", async () => {
  const { dir, docker, read } = setup();
  const config = restartedBridge(dir, docker, dir);
  const before = read();
  await assert.rejects(config.save({ content: "candidate", version: versionOf(before) }));
  assert.equal(read(), before);
  assert.equal(docker.restarts, 0);
  assert.equal(config.busy(), false);
});

test("restart rejection restores the file and keeps recovery data until rollback is healthy", async () => {
  const { dir, docker, read } = setup();
  const state = path.join(dir, "job.json");
  const config = restartedBridge(dir, docker, state);
  const before = read();
  const restart = docker.restart;
  docker.restart = async () => {
    throw new Error("engine offline");
  };
  await config.save({ content: "candidate", version: versionOf(before) });
  assert.equal((await settled(config)).state, "failed");
  assert.equal(read(), before);
  assert.equal(JSON.parse(fs.readFileSync(state)).pending.previous, before);
  docker.restart = restart;
  const next = restartedBridge(dir, docker, state);
  await next.resume();
  assert.equal((await settled(next)).state, "restored");
  assert.equal(JSON.parse(fs.readFileSync(state)).pending, null);
});

test("resuming a save confirms a real restart and preserves later edits", async () => {
  for (const edited of [true, false]) {
    const { dir, docker, read } = setup();
    const state = path.join(dir, "job.json");
    const config = restartedBridge(dir, docker, state);
    docker.restart = () => new Promise(() => {});
    await config.save({ content: "candidate", version: versionOf(read()) });
    docker.startedAt = "t1";
    if (edited) fs.writeFileSync(path.join(dir, "settings.py"), "later");
    const next = restartedBridge(dir, docker, state);
    await next.resume();
    assert.equal((await settled(next)).state, edited ? "failed" : "applied");
    assert.equal(read(), edited ? "later" : "candidate");
    assert.equal(!!JSON.parse(fs.readFileSync(state)).pending, edited);
  }
});

test("recovery never restarts a replacement container or overwrites its settings", async () => {
  const { dir, docker, read } = setup();
  const state = path.join(dir, "job.json");
  const config = restartedBridge(dir, docker, state);
  docker.restart = () => new Promise(() => {});
  await config.save({ content: "candidate", version: versionOf(read()) });
  docker.inspect = async () => ({ id: "replacement", state: "running", startedAt: "t1" });
  let restarts = 0;
  docker.restart = async () => {
    restarts++;
  };
  const next = restartedBridge(dir, docker, state);
  await next.resume();
  assert.equal((await settled(next)).state, "failed");
  assert.ok(next.busy());
  assert.equal(read(), "candidate");
  assert.equal(restarts, 0);
  assert.equal(JSON.parse(fs.readFileSync(state)).pending.containerId, "c1");
});

test("a bridge restarted while watching a save restores a file the app did not start with", async () => {
  const { dir, docker, read } = setup({ noCheck: true });
  const stateFile = path.join(dir, "job.json");
  const first = restartedBridge(dir, docker, stateFile);
  const restart = docker.restart;
  docker.restart = () => new Promise(() => {}); // the first bridge never gets past the restart
  await first.save({ content: "DATABASES = broken\n", version: versionOf(read()) });
  assert.equal(read(), "DATABASES = broken\n");
  const kept = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  assert.equal(kept.pending.previous, "DEBUG = False\n", "the previous file is kept first");
  assert.equal(fs.statSync(stateFile).mode & 0o777, 0o600);

  docker.restart = restart;
  docker.crashes = 1;
  const second = restartedBridge(dir, docker, stateFile);
  await second.resume();
  const job = await settled(second);
  assert.equal(job.state, "restored");
  assert.equal(read(), "DEBUG = False\n");
  assert.equal(JSON.parse(fs.readFileSync(stateFile, "utf8")).pending, null);

  const third = restartedBridge(dir, docker, stateFile);
  const restarts = docker.restarts;
  await third.resume();
  assert.equal(third.status().state, "restored", "the outcome is still there for the window");
  assert.equal(docker.restarts, restarts, "nothing is done twice");
});

test("a bridge restarted while watching a save keeps it when the app stays up", async () => {
  const { dir, docker, read } = setup({ noCheck: true });
  const stateFile = path.join(dir, "job.json");
  const first = restartedBridge(dir, docker, stateFile);
  const restart = docker.restart;
  docker.restart = () => new Promise(() => {});
  await first.save({ content: "DEBUG = True\n", version: versionOf(read()) });
  docker.restart = restart;
  const second = restartedBridge(dir, docker, stateFile);
  await second.resume();
  assert.equal((await settled(second)).state, "applied");
  assert.equal(read(), "DEBUG = True\n");
  assert.equal(docker.restarts, 1, "the unchanged start time requires a restart");
});

test("a bridge restarted while restoring finishes restoring", async () => {
  const { dir, docker, read } = setup({ noCheck: true });
  const stateFile = path.join(dir, "job.json");
  fs.writeFileSync(path.join(dir, "settings.py"), "DATABASES = broken\n");
  fs.writeFileSync(
    stateFile,
    JSON.stringify({
      job: { state: "restoring", version: versionOf(read()), log: "Traceback" },
      pending: {
        file: "settings.py",
        oldStart: "t0",
        containerId: "c1",
        restoring: true,
        previous: "DEBUG = False\n",
        stat: null,
        since: 0,
      },
    }),
  );
  const bridge = restartedBridge(dir, docker, stateFile);
  await bridge.resume();
  const job = await settled(bridge);
  assert.equal(job.state, "restored");
  assert.equal(job.log, "Traceback");
  assert.equal(read(), "DEBUG = False\n");
});
