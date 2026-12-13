import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

export function normalizeDirectory(value, allowedRoot) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error("folder path is required");
  }
  if (/[\x00-\x1f\x7f]/.test(value)) {
    throw new Error("folder path contains a control character");
  }
  const normalized = path.posix.normalize(value.trim()).replace(/\/+$/, "");
  if (!normalized.startsWith("/")) {
    throw new Error("folder path must be absolute");
  }
  const root = path.posix.normalize(allowedRoot);
  if (normalized === root || normalized === "/") {
    throw new Error(`choose a folder below ${root}`);
  }
  if (!normalized.startsWith(`${root}/`)) {
    throw new Error(`folder must be below ${root}`);
  }
  return normalized;
}

export function hostPath(containerPath, allowedRoot, hostRoot) {
  const root = path.posix.normalize(allowedRoot);
  const relative = containerPath.slice(root.length).replace(/^\/+/, "");
  return path.posix.join(hostRoot, relative);
}

export function isInside(parent, child) {
  const base = path.posix.resolve(parent);
  const target = path.posix.resolve(child);
  return target === base || target.startsWith(`${base}/`);
}

const outside = () => new Error("folder is outside the allowed volume");
const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

/** The share is a fixed Docker mount. Resolve every subsequent component against
 * the previous descriptor, never by traversing the original pathname again. */
export async function openFolder(root, relative = "", create = false) {
  const parts = relative ? relative.split("/") : [];
  if (parts.some((part) => !part || part === "." || part === "..")) throw outside();
  const expected = path.join(await fs.realpath(root), relative);
  let handle = await fs.open(root, flags);
  let current = root;
  const pinned = () => (process.platform === "linux" ? `/proc/self/fd/${handle.fd}` : current);
  async function verify() {
    const real =
      process.platform === "linux" ? await fs.readlink(pinned()) : await fs.realpath(pinned());
    if (real !== expected) throw outside();
  }
  try {
    for (const part of parts) {
      const next = path.join(pinned(), part);
      if (create)
        await fs.mkdir(next).catch((error) => {
          if (error.code !== "EEXIST") throw error;
        });
      const parent = handle;
      handle = await fs.open(next, flags);
      await parent.close();
      current = path.join(current, part);
    }
    await verify();
    return { handle, relative, path: pinned(), verify, close: () => handle.close() };
  } catch (error) {
    await handle.close();
    if (["ELOOP", "ENOTDIR", "EMLINK"].includes(error.code)) throw outside();
    throw error;
  }
}
