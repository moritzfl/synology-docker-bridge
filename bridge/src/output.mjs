import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import { constants } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readPrivateFile, writePrivateFile } from "./private-file.mjs";
import { isInside, normalizeDirectory, openFolder } from "./validate.mjs";

const helper = fileURLToPath(new URL("../rename-exclusive", import.meta.url));

/** EXDEV and unsupported kernels/filesystems are errors, never a copy or replacing rename. */
export function moveExclusive(from, to, name, destination = name) {
  return new Promise((resolve, reject) => {
    const child = spawn(helper, [name, destination], {
      stdio: ["ignore", "ignore", "ignore", from.handle.fd, to.handle.fd],
      env: {},
    });
    // ENOENT from spawn means the helper is missing, not that an entry disappeared.
    child.once("error", (error) =>
      reject(new Error("cannot run exclusive move", { cause: error })),
    );
    child.once("exit", (code) => {
      if (code === 0) return resolve();
      const errno = Object.keys(constants.errno).find((key) => constants.errno[key] === code);
      reject(Object.assign(new Error(`exclusive move failed: ${errno || code}`), { code: errno }));
    });
  });
}

function fileId(stat) {
  return `${stat.dev}:${stat.ino}`;
}

async function entryId(folder, name) {
  if (!name || name.includes("/") || name === "." || name === "..")
    throw new Error("invalid entry");
  try {
    return fileId(await fs.lstat(path.join(folder.path, name), { bigint: true }));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

// Remove only a symlink. Move it out of the writable namespace before inspecting
// it, so a concurrent writer can never trick us into deleting a regular file.
async function removeLink(root, name, expected) {
  const stagePath = await fs.mkdtemp(path.join(root.path, ".bridge-link-"));
  const stage = await openFolder(`${root.path}/.`, path.basename(stagePath));
  try {
    if ((await stage.handle.stat()).uid !== process.getuid())
      throw new Error("unsafe link staging directory");
    // On DSM, even a new mkdtemp directory can inherit write access from the share.
    await stage.handle.chmod(0o700);
    if (((await stage.handle.stat()).mode & 0o777) !== 0o700)
      throw new Error("unsafe link staging directory");
    await moveExclusive(root, stage, name, "old");
    const old = path.join(stage.path, "old");
    if ((await fs.readlink(old).catch(() => null)) !== expected) {
      await moveExclusive(stage, root, "old", name);
      throw new Error("output link changed");
    }
    await fs.unlink(old);
  } finally {
    await stage.close();
    await fs.rmdir(stagePath);
  }
}

export function createOutput({ config, docker, save, journal, log }) {
  const { hostRoot, allowedRoot, outputLink, container } = config;
  const relative = (value) => path.relative(allowedRoot, normalizeDirectory(value, allowedRoot));
  let pending;
  try {
    pending = JSON.parse(readPrivateFile(journal));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  function record(next) {
    writePrivateFile(journal, JSON.stringify(next));
    pending = next;
  }

  async function checkContainer() {
    const info = await docker.inspect(container);
    if (!info?.id || (pending && info.id !== pending.containerId))
      throw new Error("output container changed or unavailable");
    return info;
  }

  async function start() {
    await checkContainer();
    await docker.start(pending.containerId);
    if ((await checkContainer()).state !== "running") throw new Error("app did not start");
    record(null);
  }

  async function point(folder) {
    await folder.verify();
    const root = await openFolder(hostRoot);
    const link = path.join(root.path, outputLink);
    try {
      const old = await fs.readlink(link).catch((error) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      if (old !== folder.relative) {
        if (old !== null) await removeLink(root, outputLink, old);
        await fs.symlink(folder.relative, link);
      }
      await folder.verify();
      if ((await fs.readlink(link)) !== folder.relative) throw new Error("output link changed");
      await root.handle.sync();
    } finally {
      await root.close();
    }
  }

  async function prepare(value) {
    const folder = await openFolder(hostRoot, relative(value), true);
    try {
      await point(folder);
      const legacy = ".bridge-current";
      if (
        outputLink !== legacy &&
        (await fs.readlink(path.join(hostRoot, legacy)).catch(() => null)) === folder.relative
      ) {
        const root = await openFolder(hostRoot);
        try {
          await removeLink(root, legacy, folder.relative);
        } finally {
          await root.close();
        }
      }
    } finally {
      await folder.close();
    }
  }

  // The write-ahead manifest covers a crash between a rename and the next JS instruction.
  // A name alone is not proof that the entry now at the destination belongs to this job.
  async function rollback(from, to) {
    await from.verify();
    await to.verify();
    for (const [name, id] of pending.entries) {
      const source = await entryId(from, name);
      const destination = await entryId(to, name);
      if (source === id) continue;
      if (destination !== id) {
        if (source === null && destination === null) continue;
        throw new Error("output entry changed during recovery");
      }
      await moveExclusive(to, from, name);
      if ((await entryId(from, name)) !== id) throw new Error("output entry changed");
    }
    await from.handle.sync();
    await to.handle.sync();
    await point(from);
    save(pending.previous);
    await start();
  }

  async function withFolders(previous, target, create, operation) {
    const from = await openFolder(hostRoot, relative(previous));
    try {
      const to = await openFolder(hostRoot, relative(target), create);
      try {
        // A restart loses the pinned descriptors. Never restore into replacement directories.
        const sourceId = fileId(await from.handle.stat({ bigint: true }));
        const targetId = fileId(await to.handle.stat({ bigint: true }));
        if (pending && (pending.sourceId !== sourceId || pending.targetId !== targetId))
          throw new Error("output directories changed during recovery");
        return await operation(from, to, { sourceId, targetId });
      } finally {
        await to.close();
      }
    } finally {
      await from.close();
    }
  }

  async function change(previous, target, move) {
    if (
      isInside(previous, target) ||
      isInside(target, previous) ||
      relative(target).split("/")[0] === outputLink
    )
      throw new Error("choose a separate output folder");
    return withFolders(previous, target, true, async (from, to, ids) => {
      const moved = [];
      const skipped = [];
      if ((await fs.readlink(path.join(hostRoot, outputLink))) !== from.relative)
        throw new Error("output link changed");
      const { id: containerId } = await checkContainer();
      record({ previous, target, containerId, ...ids, entries: [] });
      try {
        await docker.stop(containerId);
        await from.verify();
        await to.verify();
        if (move) {
          const entries = [];
          for (const bytes of await fs.readdir(from.path, { encoding: "buffer" })) {
            const name = bytes.toString("utf8");
            if (!Buffer.from(name).equals(bytes)) throw new Error("non-UTF-8 output entry");
            if (name === outputLink) continue;
            const id = await entryId(from, name);
            if (!id) continue;
            if (await entryId(to, name)) skipped.push(name);
            else entries.push([name, id]);
          }
          record({ ...pending, entries });
          for (const [name, id] of entries) {
            const current = await entryId(from, name);
            if (!current) continue;
            if (current !== id) {
              skipped.push(name);
              continue;
            }
            try {
              await moveExclusive(from, to, name);
            } catch (error) {
              if (error.code === "ENOENT") continue;
              if (error.code !== "EEXIST") throw error;
              skipped.push(name);
              continue;
            }
            if ((await entryId(to, name)) !== id) throw new Error("output entry changed");
            moved.push(name);
          }
          await from.handle.sync();
          await to.handle.sync();
        }
        await from.verify();
        await point(to);
        save(target);
        await start();
        return { moved, skipped };
      } catch (error) {
        log("warn", "output change failed; rolling back", { error: error.message });
        // A timed-out start may actually have succeeded.
        await checkContainer();
        await docker.stop(containerId);
        await rollback(from, to);
        throw error;
      }
    });
  }

  return {
    change,
    pending: () => !!pending,
    async resume(current) {
      if (!pending) return prepare(current);
      await withFolders(pending.previous, pending.target, false, async (from, to) => {
        await checkContainer();
        await docker.stop(pending.containerId);
        await rollback(from, to);
      });
    },
  };
}
