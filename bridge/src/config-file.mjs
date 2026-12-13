import crypto from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { isInside } from "./validate.mjs";
import { parseFileOwner, resolveUser } from "./access.mjs";
import { readPrivateFile, writePrivateFile } from "./private-file.mjs";

export const MAX_BYTES = 256 * 1024;

export class ConfigError extends Error {
  constructor(status, code, extra = {}) {
    super(code);
    this.status = status;
    this.code = code;
    Object.assign(this, extra);
  }
}

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

/** Identifies one saved state of the file, so a save can tell whether someone else saved since. */
export function versionOf(content) {
  return content === null ? "" : crypto.createHash("sha256").update(content).digest("hex");
}

/**
 * The app's settings file in its data folder, edited from the DSM window. Saving checks the file
 * first (a command in the app's container), then restarts the app. If the app does not come back
 * and stay up, restore the previous file and verify that restart too. Preserve the journal
 * when we cannot confirm either result.
 *
 * `dir` is the data folder as the bridge sees it, `containerDir` as the app sees it. `stateFile`
 * keeps a save the bridge is still watching, with the previous file, so a restart of the bridge
 * (a crash, a reboot of the NAS) does not leave a file behind that the app cannot start with.
 */
export function createConfigFile({
  dir,
  file,
  owner = "",
  containerDir = "/data",
  check = [],
  ready = [],
  docker,
  container,
  reachable,
  log = () => {},
  pollMs = 2000,
  settleMs = 30_000,
  timeoutMs = 600_000,
  checkTimeoutMs = 60_000,
  stateFile = "",
}) {
  const target = path.posix.join(dir, file);
  const name = path.posix.basename(file);
  const configuredOwner = owner ? parseFileOwner(owner) : null;
  if (owner && !configuredOwner) throw new Error("BRIDGE_CONFIG_OWNER must be numeric UID:GID");
  let job = { state: "idle" };
  let pending = null;

  /** Records the job, and while one is pending, the previous file, before anything else. */
  function remember(next, nextPending = pending) {
    if (stateFile) writePrivateFile(stateFile, JSON.stringify({ job: next, pending: nextPending }));
    job = next;
    pending = nextPending;
  }

  /**
   * The data folder and the file's parent with symlinks resolved. The app owns the folder's
   * contents, so a symlinked parent must not lead the root bridge outside it.
   */
  async function resolved() {
    let root;
    try {
      root = await fs.realpath(dir);
    } catch (error) {
      if (error.code === "ENOENT") return { parent: null, root: null };
      throw error;
    }
    let parent;
    try {
      parent = await fs.realpath(path.posix.dirname(target));
    } catch (error) {
      if (error.code === "ENOENT") return { parent: null, root };
      throw error;
    }
    if (!isInside(root, parent)) throw new ConfigError(409, "not-a-file");
    return { parent, root };
  }

  /**
   * Opens the resolved parent as a directory and returns a name resolver for entries in it. On
   * Linux the names go through `/proc/self/fd`, so the app cannot redirect a write by renaming
   * the directory or replacing a parent component with a symlink between the check and the use.
   * The directory descriptor itself is opened without following a final symlink, and the real
   * path behind the descriptor is checked again.
   */
  async function openParent() {
    const { parent, root } = await resolved();
    if (!parent) return null;
    let handle;
    try {
      handle = await fs.open(
        parent,
        constants.O_RDONLY | (constants.O_DIRECTORY || 0) | constants.O_NOFOLLOW,
      );
    } catch (error) {
      if (["ELOOP", "ENOTDIR"].includes(error.code)) throw new ConfigError(409, "not-a-file");
      throw error;
    }
    try {
      const real =
        process.platform === "linux"
          ? await fs.readlink(`/proc/self/fd/${handle.fd}`)
          : await fs.realpath(parent);
      if (!isInside(root, real)) throw new ConfigError(409, "not-a-file");
      const at = (entry) =>
        process.platform === "linux"
          ? `/proc/self/fd/${handle.fd}/${entry}`
          : path.posix.join(parent, entry);
      return { handle, at };
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  async function current(pinned) {
    const opened = pinned || (await openParent());
    if (!opened) return { content: null, stat: null };
    const { handle: directory, at } = opened;
    let handle;
    try {
      try {
        handle = await fs.open(
          at(name),
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
      } catch (error) {
        if (error.code === "ENOENT") return { content: null, stat: null };
        if (["ELOOP", "ENOTDIR"].includes(error.code)) throw new ConfigError(409, "not-a-file");
        throw error;
      }
      const stat = await handle.stat();
      if (!stat.isFile()) throw new ConfigError(409, "not-a-file");
      if (stat.size > MAX_BYTES) throw new ConfigError(413, "too-large");
      const data = Buffer.alloc(MAX_BYTES + 1);
      let length = 0;
      while (length < data.length) {
        const { bytesRead } = await handle.read(data, length, data.length - length);
        if (!bytesRead) return { content: data.toString("utf8", 0, length), stat };
        length += bytesRead;
      }
      throw new ConfigError(413, "too-large");
    } finally {
      await handle?.close();
      if (!pinned) await directory.close();
    }
  }

  /** Writes a fresh random name inside the opened folder, then renames it into place. */
  async function write(content, stat, expected, onReplace) {
    const opened = await openParent();
    if (!opened) throw new ConfigError(409, "not-a-file");
    const { handle: directory, at } = opened;
    async function unchanged() {
      if (versionOf((await current(opened)).content) !== expected)
        throw new ConfigError(409, "changed");
    }
    try {
      if (content === null) {
        await unchanged();
        await fs.rm(at(name), { force: true });
        await directory.sync();
        return;
      }
      let temporary;
      let handle;
      for (let attempt = 0; ; attempt++) {
        temporary = `.${name}.bridge-${crypto.randomBytes(8).toString("hex")}`;
        try {
          handle = await fs.open(at(temporary), "wx", 0o600);
          break;
        } catch (error) {
          if (error.code === "EEXIST" && attempt < 5) continue;
          throw error;
        }
      }
      try {
        // DSM may inherit share ACLs even on a file created with mode 0600.
        await handle.chmod(0o600);
        await handle.writeFile(content);
        if (stat) await handle.chown(stat.uid, stat.gid);
        await handle.chmod(stat ? stat.mode & 0o777 : 0o600);
        await handle.sync();
        await unchanged();
        await fs.rename(at(temporary), at(name));
        onReplace?.();
        await directory.sync();
      } catch (error) {
        await handle.close().catch(() => {});
        await fs.rm(at(temporary), { force: true }).catch(() => {});
        throw error;
      }
      await handle.close();
    } finally {
      await directory.close();
    }
  }

  /** Never silently write a private root-owned file for an unresolved non-root user. */
  async function appOwner(info) {
    if (configuredOwner) return configuredOwner;
    if (!info) throw new ConfigError(409, "config-owner");
    if (!info.user || /^(root|0)(:|$)/.test(info.user)) return null;
    const resolvedOwner = await resolveUser(info, docker, info.id);
    if (!resolvedOwner) throw new ConfigError(409, "config-owner");
    return resolvedOwner;
  }

  /** Keep existing permissions; repair a private root-owned file left by an older save. */
  function savedStat(stat, owner) {
    const readable = stat && stat.mode & (stat.gid === owner?.gid ? 0o044 : 0o004);
    if (owner && (configuredOwner || !stat || (stat.uid === 0 && !readable))) {
      return { ...owner, mode: stat?.mode ?? 0o600 };
    }
    return stat;
  }

  function previousStat(stat, owner) {
    if (!stat) return null;
    // DSM reports 000 for root-owned files the app reads through a share ACL.
    // chmod(000) on a replacement removes that ACL, including during rollback.
    if (owner && (stat.uid === 0 || stat.uid === owner.uid) && !(stat.mode & 0o777))
      return { ...owner, mode: 0o600 };
    return { mode: stat.mode, uid: stat.uid, gid: stat.gid };
  }

  /** Runs the app's own check on the candidate; the app reads it from its data folder. */
  async function runCheck(content, info, owner) {
    if (!check.length) return { ok: true, output: "" };
    // A random regular file directly in the app's data folder: no directory to chmod or chown,
    // and every write and ownership change happens through an open descriptor. The app can still
    // rename the entry after it is written, but that only breaks its own check; it cannot redirect
    // a root operation at another file.
    let candidatePath;
    let handle;
    for (let attempt = 0; ; attempt++) {
      candidatePath = path.posix.join(dir, `.${crypto.randomBytes(8).toString("hex")}-${name}`);
      try {
        handle = await fs.open(candidatePath, "wx", 0o600);
        break;
      } catch (error) {
        if (error.code === "EEXIST" && attempt < 5) continue;
        throw error;
      }
    }
    try {
      await handle.chmod(0o600);
      await handle.writeFile(content);
      if (owner) await handle.chown(owner.uid, owner.gid);
    } catch (error) {
      await handle.close().catch(() => {});
      await fs.rm(candidatePath, { force: true }).catch(() => {});
      throw error;
    }
    await handle.close();
    const candidate = path.posix.join(containerDir, path.posix.basename(candidatePath));
    try {
      const stat = await fs.lstat(candidatePath).catch(() => null);
      if (!stat || !stat.isFile()) throw new ConfigError(409, "not-a-file");
      const result = await docker
        .exec(
          info.id,
          check.map((arg) => arg.replaceAll("{file}", candidate)),
          { timeout: checkTimeoutMs },
        )
        .catch((error) => {
          log("warn", "settings check unavailable", { error: error.message });
          throw new ConfigError(409, "check-unavailable");
        });
      return { ok: result.exitCode === 0, output: result.output.trim().slice(0, 8000) };
    } finally {
      await fs.rm(candidatePath, { force: true }).catch(() => {});
    }
  }

  /**
   * Whether the app is really up. Some apps answer with a maintenance page while they set up, so
   * an app may name a command (`ready`) that succeeds only then; otherwise use HTTP health.
   */
  async function up() {
    if (!ready.length) return reachable();
    const result = await docker
      .exec(pending.containerId, ready, { timeout: 15_000 })
      .catch(() => null);
    return result?.exitCode === 0;
  }

  /**
   * After a restart the app must be up and stay up for `settleMs`, in the container that was
   * started. A crash restarts the container (a new start time) or stops it; either fails.
   */
  async function healthy(startedAt) {
    const started = Date.now();
    let stableSince = null;
    for (;;) {
      const info = await docker.inspect(container).catch(() => null);
      if (
        !info ||
        info.state !== "running" ||
        info.startedAt !== startedAt ||
        info.id !== pending.containerId ||
        info.health === "unhealthy"
      ) {
        return false;
      }
      if (info.health !== "starting" && (await up())) {
        stableSince ??= Date.now();
        if (Date.now() - stableSince >= settleMs) {
          // A readiness command can take seconds. Check the same instance is still serving.
          const latest = await inspectSame();
          return (
            latest.state === "running" &&
            latest.startedAt === startedAt &&
            (!latest.health || latest.health === "healthy")
          );
        }
      } else {
        stableSince = null;
      }
      if (Date.now() - started > timeoutMs) return false;
      await sleep(pollMs);
    }
  }

  async function inspectSame() {
    const info = await docker.inspect(container);
    if (!info || info.id !== pending.containerId || !info.startedAt)
      throw new Error("settings container changed or unavailable");
    return info;
  }

  async function watchCandidate(initial) {
    let info = initial || (await inspectSame());
    if (!pending.confirmedStart) {
      // A prepared journal alone does not prove that the file was in place at startup.
      if (initial || !pending.installed || info.startedAt === pending.oldStart) {
        await docker.restart(info.id);
        const before = info.startedAt;
        info = await inspectSame();
        if (info.startedAt === before) throw new Error("restart not confirmed");
      }
      remember(job, { ...pending, confirmedStart: info.startedAt });
    }
    return healthy(pending.confirmedStart);
  }

  async function restore() {
    const { previous, stat } = pending;
    const before = await inspectSame();
    const disk = versionOf((await current()).content);
    if (disk === job.version) await write(previous, stat, job.version);
    else if (disk !== versionOf(previous)) throw new ConfigError(409, "changed");
    await docker.restart(before.id);
    const info = await inspectSame();
    if (
      before.startedAt === info.startedAt ||
      !(await healthy(info.startedAt)) ||
      versionOf((await current()).content) !== versionOf(previous)
    )
      throw new Error("previous settings could not be confirmed");
    remember({ ...job, state: "restored" }, null);
  }

  function failed(error) {
    log("warn", "settings recovery incomplete", { error: error.message });
    job = { ...job, state: "failed", log: [job.log, error.message].filter(Boolean).join("\n") };
    try {
      remember(job);
    } catch (journalError) {
      log("warn", "settings journal unavailable", { error: journalError.message });
    }
  }

  async function apply(initial) {
    try {
      if (!initial) await inspectSame();
      if (job.state !== "restoring") {
        const disk = initial ? job.version : versionOf((await current()).content);
        if (disk !== job.version) {
          if (!pending.installed && disk === versionOf(pending.previous)) {
            remember({ ...job, state: "failed", log: "save interrupted before replacement" }, null);
            return;
          }
          throw new ConfigError(409, "changed");
        }
        let failure = "";
        const ok = await watchCandidate(initial).catch((error) => {
          failure = error.message;
          return false;
        });
        if (versionOf((await current()).content) !== job.version)
          throw new ConfigError(409, "changed");
        if (ok) {
          remember({ ...job, state: "applied" }, null);
          return;
        }
        const output =
          failure ||
          (await docker
            .logs(pending.containerId, { since: pending.since, tail: 60 })
            .catch(() => ""));
        remember(
          { ...job, state: "restoring", log: output.trim().slice(-8000) },
          { ...pending, restoring: true },
        );
        log("warn", "app did not start with the new settings; restoring", { file });
      }
      await restore();
    } catch (error) {
      failed(error);
    }
  }

  return {
    file,

    async read() {
      const { content } = await current();
      return {
        file,
        content: content ?? "",
        exists: content !== null,
        version: versionOf(content),
      };
    },

    status() {
      return job;
    },

    busy() {
      return !!pending || job.state === "checking";
    },

    /** After a restart of the bridge: sees through a save it was still watching. */
    async resume() {
      if (!stateFile) return;
      let saved;
      try {
        saved = JSON.parse(readPrivateFile(stateFile));
      } catch (error) {
        if (error.code === "ENOENT") return;
        throw error;
      }
      if (!saved?.job?.state) throw new Error("invalid settings journal");
      job = saved.job;
      if (!saved.pending) return;
      pending = saved.pending;
      if (!job.version || !pending.containerId || !pending.oldStart || pending.file !== file) {
        job = {
          ...job,
          state: "failed",
          log: "unverifiable settings journal; manual recovery required",
        };
        return;
      }
      job = { ...job, state: pending.restoring ? "restoring" : "restarting" };
      void apply();
    },

    /** Checks and saves `content`, then restarts the app in the background; see status(). */
    async save({ content, version }) {
      if (typeof content !== "string") throw new ConfigError(400, "invalid");
      if (Buffer.byteLength(content) > MAX_BYTES) throw new ConfigError(413, "too-large");
      if (pending || job.state === "checking") {
        throw new ConfigError(409, "busy");
      }
      const last = job;
      const id = crypto.randomUUID();
      job = { state: "checking", id };
      let replaced = false;
      try {
        const { content: before, stat } = await current();
        if (version !== versionOf(before)) throw new ConfigError(409, "changed");
        const info = await docker.inspect(container);
        if (check.length && (!info?.id || info.state !== "running"))
          throw new ConfigError(409, "check-unavailable");
        const owner = await appOwner(info);
        const result = await runCheck(content, info, owner);
        if (!result.ok) return { ok: false, problem: result.output || "check failed" };
        const latest = await docker.inspect(container);
        if (
          !latest?.id ||
          !latest.startedAt ||
          latest.id !== info?.id ||
          latest.startedAt !== info.startedAt
        )
          throw new ConfigError(409, "changed");
        const versionNext = versionOf(content);
        const previous = previousStat(stat, owner);
        remember(
          { id, state: "restarting", notes: result.output, version: versionNext },
          {
            file,
            previous: before,
            containerId: latest.id,
            oldStart: latest.startedAt,
            stat: previous,
            since: Math.floor(Date.now() / 1000) - 1,
          },
        );
        await write(content, savedStat(previous, owner), version, () => {
          replaced = true;
        });
        // Only a start *after* replacement can count as proof on recovery.
        const installed = await inspectSame();
        remember(job, { ...pending, installed: true, oldStart: installed.startedAt });
        void apply(installed);
        return { ok: true, id, notes: result.output, version: versionNext };
      } catch (error) {
        if (pending) {
          try {
            if (!replaced) {
              remember(last, null);
            } else {
              remember(
                { ...job, state: "restoring", log: error.message },
                { ...pending, restoring: true },
              );
              void apply();
            }
          } catch (journalError) {
            failed(journalError);
          }
        }
        throw error;
      } finally {
        if (job.state === "checking") job = last;
      }
    },
  };
}
