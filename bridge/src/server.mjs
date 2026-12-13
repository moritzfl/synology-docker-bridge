import { fork } from "node:child_process";
import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { ConfigError, createConfigFile } from "./config-file.mjs";
import { createUpdates } from "./updates.mjs";
import { loadConfig } from "./config.mjs";
import { probe, resolveUser } from "./access.mjs";
import { requestUrl } from "./request-url.mjs";
import { log, sendJson } from "./http.mjs";
import { dsmEmail, ensureSecret } from "./identity.mjs";
import * as dotenv from "./dotenv.mjs";
import { createDocker } from "./docker.mjs";
import { pruneSuperseded } from "./images.mjs";
import { writePrivateFile } from "./private-file.mjs";
import { ensureFolder, hostPath, isInside, normalizeDirectory, realFolder } from "./validate.mjs";

const config = loadConfig();
const docker = createDocker({ socketPath: config.dockerSocket });
const inspectContainer = (name) => docker.inspect(name);
if (!config.token) {
  console.error("bridge token missing; set BRIDGE_TOKEN or BRIDGE_TOKEN_FILE");
  process.exit(1);
}

const packageOwner = fsSync.existsSync(config.tokenFile)
  ? fsSync.lstatSync(config.tokenFile)
  : null;
let env = dotenv.read(config.envFile, packageOwner?.uid);
if (config.output) {
  // The default folder sits in the share wherever it is; a saved folder outside it (an earlier
  // version, or a share that moved volumes) falls back to it rather than to a path that is gone.
  const defaultDir = config.outputSubdir
    ? path.posix.join(config.allowedRoot, config.outputSubdir)
    : config.defaultOutputDir;
  const saved = env[config.outputKey];
  if (!saved || !isInside(config.allowedRoot, saved) || saved === config.allowedRoot) {
    env[config.outputKey] = defaultDir;
  }
}

function writeEnv() {
  // The bridge runs as root; keep the files writable by the package scripts. The ownership is
  // applied through the open descriptor, never to a path the package user could swap first.
  const owner = packageOwner?.isFile() ? packageOwner : null;
  dotenv.write(config.envFile, env, owner);
  if (config.stateEnvFile) {
    dotenv.write(config.stateEnvFile, env, owner);
  }
}

writeEnv();

let outputDir = env[config.outputKey];
// Shared with the app through its data folder; see identity.mjs.
let identitySecret = "";
// False while a named app user has not been resolved yet, so a later request can retry.
let identitySecretReady = false;
let controlServer = null;
let worker;
const acknowledgements = new Map();

// Only the manager initiates IPC. Worker replies can acknowledge a pending message,
// never select a file, container or privileged operation.
function notifyProxy(message, id = crypto.randomUUID()) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => {
        acknowledgements.delete(id);
        reject(new Error("proxy did not acknowledge message"));
      },
      id === "ready" ? 30_000 : 5000,
    );
    acknowledgements.set(id, () => {
      clearTimeout(timer);
      acknowledgements.delete(id);
      resolve();
    });
    worker.send({ ...message, id });
  });
}

async function startWorker() {
  worker = fork(new URL("./proxy.mjs", import.meta.url), {
    env: {},
    execArgv: [],
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });
  worker.on("message", (id) => acknowledgements.get(id)?.());
  worker.on("exit", () => process.exit(worker.killed ? 0 : 1));
  const keys = [
    "controlPort",
    "internalPort",
    "prefix",
    "appTitle",
    "appId",
    "authMode",
    "allowedOrigins",
    "oneTimeSeconds",
    "sessionSeconds",
    "verifySeconds",
    "identityHeaders",
    "publicPaths",
    "publicCookies",
    "ownOrigin",
    "sessionCookie",
    "sessionCookieBase",
    "dsmHttpPort",
    "dsmHttpsPort",
  ];
  await notifyProxy(Object.fromEntries(keys.map((key) => [key, config[key]])), "ready");
}

const configFile =
  config.configFile && config.dataDir
    ? createConfigFile({
        dir: config.dataDir,
        file: config.configFile,
        owner: config.configOwner,
        check: config.configCheck,
        ready: config.configReady,
        docker,
        container: config.container,
        reachable: () => appReachable(true),
        log,
        settleMs: config.configSettleSeconds * 1000,
        timeoutMs: config.configTimeoutSeconds * 1000,
        stateFile:
          config.configStateFile || path.join(path.dirname(config.tokenFile), "config-job.json"),
      })
    : null;

const updates =
  config.updatesImage && config.updatesCurrent
    ? createUpdates({
        image: config.updatesImage,
        current: config.updatesCurrent,
        url: config.updatesUrl,
        stateFile: config.updatesStateFile,
        log,
      })
    : null;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function authorized(request) {
  const header = request.headers.authorization || "";
  const match = /^Bearer (.+)$/.exec(header);
  if (!match) {
    return false;
  }
  const supplied = Buffer.from(match[1]);
  const expected = Buffer.from(config.token);
  return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
}

async function readJson(request, limit = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) {
      throw new HttpError(413, "request body too large");
    }
    chunks.push(chunk);
  }
  if (chunks.length === 0) {
    return {};
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "invalid JSON body");
  }
}

function appReachable(checkHealth = false) {
  return new Promise((resolve) => {
    const request = http.get(
      {
        host: "127.0.0.1",
        port: config.internalPort,
        path: config.appPath,
        signal: AbortSignal.timeout(1500),
        headers: { "User-Agent": "dsm-docker-bridge/1" },
      },
      (response) => {
        response.destroy();
        resolve(response.statusCode >= 200 && response.statusCode < (checkHealth ? 400 : 500));
      },
    );
    request.on("error", () => resolve(false));
  });
}

async function status(admin = false) {
  let container = null;
  try {
    container = await inspectContainer(config.container);
  } catch (error) {
    log("debug", "container inspect failed", { error: error.message });
  }
  const running = container?.state === "running";
  const update = admin && updates ? updates.status() : null;
  return {
    app: config.appTitle,
    framework: config.frameworkVersion,
    state: container?.state || "missing",
    health: container?.health || "",
    reachable: running ? await appReachable() : false,
    ...(admin
      ? {
          container: config.container,
          image: container?.image || "",
          internalPort: config.internalPort,
        }
      : {}),
    path: config.appPath,
    ...(update ? { update } : {}),
    ...(config.output && admin
      ? {
          outputParent: config.allowedRoot,
          outputDir,
          outputContainerDir: env[config.outputContainerKey] || containerLinkPath(),
        }
      : {}),
  };
}

/**
 * The data folder's real path on the NAS, for DSM's permission dialogs. The compose file names
 * it through DSM's per-package link, whose target says which volume the share is on.
 */
async function dataHostPath() {
  const configured = String(env.APP_DATA_DIR || "");
  const match = /^\/var\/packages\/[^/]+\/shares\/([^/]+)(\/.*)?$/.exec(configured);
  if (!match || !config.sharesDir) return configured;
  try {
    const target = await fs.readlink(path.posix.join(config.sharesDir, match[1]));
    return path.posix.join(target, match[2] || "");
  } catch {
    return configured;
  }
}

/** The folders the app uses, and whether its own user may read and write them. */
async function access() {
  const container = await inspectContainer(config.container);
  const user = await resolveUser(container, docker, config.container);
  if (!user) return { folders: [] };
  const folders = [];
  if (config.dataDir) {
    folders.push({
      key: "data",
      path: await dataHostPath(),
      ...(await probe(config.dataDir, user)),
    });
  }
  if (config.output && outputDir) {
    const host = hostPath(outputDir, config.allowedRoot, config.hostRoot);
    // A folder inside a shared folder is out of reach while the shared folder itself is closed.
    const share = await probe(config.hostRoot, user);
    folders.push({
      key: "output",
      path: outputDir,
      share: config.allowedRoot,
      shareOpen: share.read,
      ...(await probe(host, user)),
    });
  }
  return { folders };
}

function linkHostPath() {
  return path.posix.join(config.hostRoot, config.outputLink);
}

function containerLinkPath() {
  return path.posix.join(config.outputContainerRoot, config.outputLink);
}

async function pointLink(target) {
  const root = await fs.realpath(config.hostRoot);
  let host;
  try {
    host = await fs.realpath(hostPath(target, config.allowedRoot, config.hostRoot));
  } catch {
    throw new HttpError(400, "folder is outside the output volume");
  }
  const relative = path.posix.relative(root, host);
  if (!relative || relative.startsWith("..")) {
    throw new HttpError(400, "folder is outside the output volume");
  }
  const link = linkHostPath();
  const stat = await fs.lstat(link).catch((error) => {
    if (error.code !== "ENOENT") {
      throw error;
    }
    return null;
  });
  if (stat && !stat.isSymbolicLink()) {
    throw new HttpError(409, "the output link path is occupied by a real folder");
  }
  const temporary = `${link}.tmp.${crypto.randomBytes(8).toString("hex")}`;
  await fs.symlink(relative, temporary, "dir");
  try {
    await fs.rename(temporary, link);
  } catch (error) {
    await fs.rm(temporary, { force: true });
    throw error;
  }
}

async function ensureLink() {
  const link = linkHostPath();
  try {
    const stat = await fs.lstat(link);
    if (!stat.isSymbolicLink()) {
      // A real directory from an older layout: leave it alone rather than
      // destroying user data. The app keeps using the explicit path in that case.
      log("warn", "output link path is not a symlink", { link });
      return;
    }
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
  }
  const root = await fs.realpath(config.hostRoot);
  const host = await ensureFolder(
    config.hostRoot,
    hostPath(outputDir, config.allowedRoot, config.hostRoot),
  );
  await pointLink(outputDir);
  await removeLegacyLink(path.posix.relative(root, host));
}

// Earlier versions used one link name for every package. Drop it once it is ours; another
// package's link (pointing elsewhere) stays until that package upgrades too.
const LEGACY_LINK = ".bridge-current";

async function removeLegacyLink(relative) {
  if (config.outputLink === LEGACY_LINK) {
    return;
  }
  const legacy = path.posix.join(config.hostRoot, LEGACY_LINK);
  try {
    if ((await fs.readlink(legacy)) === relative) {
      await fs.rm(legacy);
      log("info", "removed shared output link of an earlier version", { link: legacy });
    }
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "EINVAL") {
      log("warn", "earlier output link could not be checked", { error: error.message });
    }
  }
}

/**
 * Container Manager stores container IDs in its own config files. An upgrade
 * recreates the containers but does not refresh those IDs, so the next boot
 * fails to start the project. Keep them in sync while we are running.
 */
async function syncContainerManager() {
  if (!config.containerManagerDir) {
    return;
  }
  for (const name of [config.container, `${config.container}-bridge`]) {
    const file = path.join(config.containerManagerDir, `${name}.config`);
    let stored;
    try {
      stored = JSON.parse(await fs.readFile(file, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") {
        log("warn", "container manager config could not be read", { file, error: error.message });
      }
      continue;
    }
    let container;
    try {
      container = await inspectContainer(name);
    } catch {
      continue;
    }
    if (!container || stored.id === container.id) {
      continue;
    }
    stored.id = container.id;
    stored.image = container.image || stored.image;
    stored.labels = container.labels || stored.labels;
    try {
      writePrivateFile(file, JSON.stringify(stored));
      log("info", "container manager state synced", { name, id: container.id });
    } catch (error) {
      log("warn", "container manager config could not be updated", { file, error: error.message });
    }
  }
}

async function ensureOutput(value, moveExisting) {
  if (!config.output) {
    throw new HttpError(400, "this app has no output folder");
  }
  const target = normalizeDirectory(value, config.allowedRoot);
  if (target === config.allowedRoot) {
    throw new HttpError(400, "choose a folder below the output volume");
  }
  if (target === outputDir) {
    return { ...(await status(true)), moved: [], skipped: [] };
  }
  const previous = outputDir;
  if (isInside(previous, target)) {
    throw new HttpError(400, "choose a folder outside the current output folder");
  }

  let moved = [];
  let skipped = [];
  await docker.stop(config.container);
  let host;
  let previousHost;
  try {
    host = await ensureFolder(
      config.hostRoot,
      hostPath(target, config.allowedRoot, config.hostRoot),
    );
    previousHost = await realFolder(
      config.hostRoot,
      hostPath(previous, config.allowedRoot, config.hostRoot),
    ).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
  } catch {
    await docker.start(config.container).catch(() => {});
    throw new HttpError(400, "folder escapes the allowed volume");
  }
  try {
    if (moveExisting) {
      ({ moved, skipped } = await moveEntries(previousHost, host));
    }

    await pointLink(target);
    outputDir = target;
    env[config.outputKey] = target;
    env[config.outputContainerKey] = containerLinkPath();
    writeEnv();
    await docker.start(config.container);
  } catch (error) {
    outputDir = previous;
    env[config.outputKey] = previous;
    env[config.outputContainerKey] = containerLinkPath();
    writeEnv();
    await pointLink(previous).catch(() => {});
    await docker.start(config.container).catch(() => {});
    throw error;
  }
  log("info", "output folder changed", { outputDir, moved: moved.length, skipped: skipped.length });
  return { ...(await status(true)), moved, skipped };
}

// Moves the old output folder's entries to the new one; names that already exist there stay.
async function moveEntries(from, to) {
  const moved = [];
  const skipped = [];
  if (!from) {
    return { moved, skipped };
  }
  try {
    for (const entry of await fs.readdir(from)) {
      if (entry === config.outputLink) {
        continue;
      }
      const source = path.posix.join(from, entry);
      const destination = path.posix.join(to, entry);
      if (await exists(destination)) {
        skipped.push(entry);
        continue;
      }
      // Both directories are on the same mounted share. Rename the entry itself; never
      // descend into a destination that became a directory or symlink.
      await fs.rename(source, destination);
      moved.push(entry);
    }
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
  }
  return { moved, skipped };
}

async function exists(file) {
  try {
    await fs.lstat(file);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

async function restart() {
  await docker.restart(config.container);
  log("info", "application restarted", { container: config.container });
  return status(true);
}

async function handleControl(request, response) {
  const url = requestUrl(request.url);
  if (!url) {
    sendJson(response, 400, { error: "bad request" });
    return;
  }
  if (request.method === "GET" && url.pathname === "/health") {
    sendJson(response, 200, { ok: true });
    return;
  }
  if (!authorized(request)) {
    sendJson(response, 401, { error: "unauthorized" });
    return;
  }
  if (request.method === "GET" && url.pathname === "/status") {
    sendJson(response, 200, await status(url.searchParams.get("admin") === "1"));
    return;
  }
  if (request.method === "GET" && url.pathname === "/access") {
    sendJson(response, 200, await access());
    return;
  }
  if (request.method === "POST" && url.pathname === "/session") {
    const body = await readJson(request);
    if (!body.user || !body.origin) throw new HttpError(400, "identity required");
    if (!identitySecretReady) await prepareSecret();
    if (!identitySecretReady) throw new HttpError(503, "identity-not-ready");
    const token = crypto.randomBytes(32).toString("hex");
    await notifyProxy({
      type: "grant",
      token,
      secret: identitySecret,
      identity: {
        origin: body.origin,
        user: body.user,
        groups: body.groups,
        name: body.name,
        email: config.identityHeaders ? dsmEmail(String(body.user || ""), config.userDbFile) : "",
      },
    });
    response.writeHead(200, { "Content-Type": "text/plain", "Cache-Control": "no-store" });
    response.end(token);
    return;
  }
  if (request.method === "POST" && url.pathname === "/revoke") {
    const body = await readJson(request);

    await notifyProxy({ type: "revoke", user: String(body.user || "") });
    sendJson(response, 200, { ok: true });
    return;
  }
  if (request.method === "POST" && url.pathname === "/restart") {
    sendJson(response, 200, await restart());
    return;
  }
  if (request.method === "POST" && url.pathname === "/output") {
    const body = await readJson(request);
    sendJson(response, 200, await ensureOutput(body.path, body.moveExisting !== false));
    return;
  }
  if (url.pathname === "/updates" && updates) {
    if (request.method === "POST") {
      const body = await readJson(request);
      sendJson(response, 200, await updates.skip(String(body.skip || "")));
    } else {
      sendJson(response, 200, updates.status());
    }
    return;
  }
  if (url.pathname === "/config" || url.pathname === "/config/status") {
    if (!configFile) {
      sendJson(response, 404, { error: "no settings file" });
      return;
    }
    try {
      if (request.method === "GET" && url.pathname === "/config/status") {
        sendJson(response, 200, configFile.status());
      } else if (request.method === "GET") {
        sendJson(response, 200, await configFile.read());
      } else if (request.method === "POST") {
        sendJson(response, 200, await configFile.save(await readJson(request, 1024 * 1024)));
      } else {
        sendJson(response, 405, { error: "method" });
      }
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      sendJson(response, error.status, { error: error.code });
    }
    return;
  }
  if (request.method === "POST" && url.pathname === "/apply") {
    const body = await readJson(request);
    if (body.restart) {
      await docker.restart(config.container);
    }
    if (body.outputDir) {
      await ensureOutput(body.outputDir, body.moveExisting !== false);
    }
    sendJson(response, 200, await status(true));
    return;
  }
  sendJson(response, 404, { error: "not found" });
}

async function startControl() {
  const socket = path.join(path.dirname(config.tokenFile), "control.sock");
  try {
    if (!(await fs.lstat(socket)).isSocket()) throw new Error("control socket path is occupied");
    await fs.unlink(socket);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const server = http.createServer((request, response) => {
    handleControl(request, response).catch((error) => {
      const statusCode = error instanceof HttpError ? error.status : 500;
      log("warn", "control request failed", {
        path: requestUrl(request.url)?.pathname,
        error: error.message,
      });
      if (!response.headersSent) {
        sendJson(response, statusCode, { error: error.message || "internal error" });
      } else {
        response.destroy();
      }
    });
  });

  const mask = process.umask(0o177);
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(socket, resolve);
    });
  } finally {
    process.umask(mask);
  }
  if (packageOwner) await fs.lchown(socket, packageOwner.uid, packageOwner.gid);
  return server;
}

async function prepareSecret() {
  if (!config.identityHeaders || !config.dataDir) {
    identitySecretReady = true;
    return;
  }
  try {
    const container = await inspectContainer(config.container);
    const user = await resolveUser(container, docker, config.container);
    if (!container || (container.user && !/^(root|0)(:|$)/.test(container.user) && !user)) return;
    identitySecret = await ensureSecret(path.posix.join(config.dataDir, ".bridge-secret"), user);
    identitySecretReady = true;
  } catch (error) {
    identitySecretReady = false;
    log("warn", "identity secret could not be prepared", { error: error.message });
  }
}

async function main() {
  await prepareSecret();
  if (config.output) {
    await ensureLink().catch((error) => {
      log("warn", "output link could not be prepared", { error: error.message });
    });
  }
  await syncContainerManager().catch((error) => {
    log("warn", "container manager state could not be synced", { error: error.message });
  });
  if (configFile) {
    await configFile.resume();
  }
  await startWorker();
  controlServer = await startControl();
  log("info", "serving through DSM nginx", {
    framework: config.frameworkVersion || "unknown",
    proxy: `127.0.0.1:${config.controlPort}`,
    target: `127.0.0.1:${config.internalPort}`,
  });

  if (updates) {
    await updates.start();
  }

  if (config.imageStateFile) {
    // Give Container Manager a minute to finish starting both containers after an upgrade.
    setTimeout(() => {
      pruneSuperseded({
        stateFile: config.imageStateFile,
        containers: [config.container, `${config.container}-bridge`],
        inspect: inspectContainer,
        remove: (id) => docker.removeImage(id),
        log,
      }).catch((error) => log("warn", "image cleanup failed", { error: error.message }));
    }, 60_000).unref();
  }

  const shutdown = () => {
    log("info", "shutting down");
    controlServer?.close();

    worker?.kill();
    setTimeout(() => process.exit(0), 500).unref();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((error) => {
  log("error", "bridge failed to start", { error: error.message });
  process.exit(1);
});
