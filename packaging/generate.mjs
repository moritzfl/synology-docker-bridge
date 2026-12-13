#!/usr/bin/env node
import { execFileSync, execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { parseFileOwner } from "../bridge/src/access.mjs";
import { protectedCookie } from "../bridge/src/cookies.mjs";
import { Script } from "node:vm";
import { prepareImageArchive } from "./image-archive.mjs";
import { canonicalImageTag, taggedImage } from "./image-reference.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(here);
const templateDir = path.join(here, "templates");

function usage() {
  console.error(
    "usage: generate.mjs --config app.json [--arch x86_64|armv8] [--check]" +
      " [--skip-app-build] [--skip-bridge-build] [--output dist]",
  );
  process.exit(2);
}

function parseArgs(argv) {
  const options = {
    config: "",
    arch: "",
    check: false,
    skipAppBuild: false,
    skipBridgeBuild: false,
    output: "",
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--config") options.config = argv[++i] || "";
    else if (arg === "--arch") {
      options.arch = argv[++i];
      if (!options.arch || options.arch.startsWith("--"))
        throw new Error("--arch requires an architecture");
    } else if (arg === "--check") options.check = true;
    else if (arg === "--skip-app-build") options.skipAppBuild = true;
    else if (arg === "--skip-bridge-build") options.skipBridgeBuild = true;
    else if (arg === "--output") options.output = argv[++i] || "";
    else if (arg === "--help" || arg === "-h") usage();
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!options.config) usage();
  return options;
}

function required(config, key) {
  const value = config[key];
  if (value === undefined || value === null || String(value).trim() === "") {
    throw new Error(`missing config field: ${key}`);
  }
  return value;
}

/**
 * JSON for `JSON.parse("{{…}}")` in a script template: the contents of a double-quoted string,
 * safe inside an inline script and an HTML page. The template stays valid JavaScript.
 */
function scriptJson(value) {
  return JSON.stringify(JSON.stringify(value)).slice(1, -1).replace(/</g, "\\u003c");
}

/** Whether `child` is a real path inside `parent` (not the directory itself). */
function insideDir(parent, child) {
  const relative = path.relative(parent, child);
  return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/** A regular, non-symlinked file inside the app directory, or an error. */
function safeFile(appDir, file) {
  const root = fs.realpathSync(appDir);
  const real = fs.realpathSync(file);
  if (
    fs.lstatSync(file).isSymbolicLink() ||
    !insideDir(root, real) ||
    !fs.statSync(real).isFile()
  ) {
    throw new Error(`file must stay inside the app directory: ${file}`);
  }
  return real;
}

/** Parses the generated UI scripts without running them, so config values cannot inject code. */
function validateUiScripts(target) {
  for (const file of ["ui/bridge.js", "ui/app.html"]) {
    const source = fs.readFileSync(path.join(target, file), "utf8");
    const scripts = file.endsWith(".html")
      ? [...source.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1])
      : [source];
    for (const script of scripts) new Script(script, { filename: file });
  }
}

// Compose validates both YAML and the service model without contacting a Docker engine.
function validateCompose(target) {
  execFileSync("docker", [
    "compose",
    "-p",
    "bridge-check",
    "-f",
    path.join(target, "compose.yml"),
    "config",
    "--quiet",
  ]);
}

function render(text, values) {
  return text.replace(/\{\{([A-Za-z0-9_]+)}}/g, (_, key) => {
    if (!(key in values)) throw new Error(`missing template value: ${key}`);
    return String(values[key]);
  });
}

function copyTree(source, target, values) {
  fs.mkdirSync(target, { recursive: true });
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(target, entry.name);
    if (entry.isDirectory()) {
      copyTree(from, to, values);
    } else {
      fs.writeFileSync(to, render(fs.readFileSync(from, "utf8"), values));
    }
  }
}

const APP_ICON_SIZES = [16, 24, 32, 48, 64, 72, 256];

/** The window's shell scripts; DSM runs the CGIs as the package user. */
const UI_SCRIPTS = [
  "auth.sh",
  "status.cgi",
  "session.cgi",
  "settings.cgi",
  "access.cgi",
  "config.cgi",
  "updates.cgi",
];

/** Width / height of an SVG from its viewBox, else its width and height; 1 when unknown. */
export function svgAspect(text) {
  const root = /<svg\b[^>]*>/i.exec(text)?.[0] || "";
  const attribute = (name) =>
    new RegExp(`\\s${name}\\s*=\\s*["']([^"']*)["']`, "i").exec(root)?.[1];
  const box = (attribute("viewBox") || "")
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  if (box.length === 4 && box[2] > 0 && box[3] > 0) return box[2] / box[3];
  const width = parseFloat(attribute("width"));
  const height = parseFloat(attribute("height"));
  return width > 0 && height > 0 ? width / height : 1;
}

/** rsvg-convert arguments that draw the SVG centered on a square of `size` pixels. */
export function squareIconArgs(size, aspect) {
  const args = ["-a", "-w", String(size), "-h", String(size)];
  if (Math.abs(aspect - 1) < 0.001) return args;
  const offset = String(Math.round((size * (1 - Math.min(aspect, 1 / aspect))) / 2));
  return [
    ...args,
    "--page-width",
    String(size),
    "--page-height",
    String(size),
    aspect < 1 ? "--left" : "--top",
    offset,
  ];
}

/**
 * Icons from one SVG (`icon`), drawn at every size DSM asks for, or from a folder of ready-made
 * PNGs (`icons`) with app_{16,24,32,48,64,72,256}.png and PACKAGE_ICON*.PNG.
 */
function copyIcons(config, target) {
  const images = path.join(target, "ui", "images");
  fs.mkdirSync(images, { recursive: true });
  if (config.icon) {
    const svg = path.resolve(config.appDir, config.icon);
    if (!fs.existsSync(svg)) throw new Error(`missing icon: ${svg}`);
    safeFile(config.sourceRoot, svg);
    // A logo that is not square is centered rather than stretched.
    const aspect = svgAspect(fs.readFileSync(svg, "utf8"));
    const draw = (size, file) =>
      execFileSync("rsvg-convert", [...squareIconArgs(size, aspect), "-o", file, svg]);
    try {
      for (const size of APP_ICON_SIZES) draw(size, path.join(images, `app_${size}.png`));
    } catch (error) {
      if (error.code === "ENOENT")
        throw new Error("icon needs rsvg-convert (brew install librsvg)");
      throw error;
    }
    draw(72, path.join(target, "PACKAGE_ICON.PNG"));
    draw(256, path.join(target, "PACKAGE_ICON_256.PNG"));
    return;
  }
  const icons = path.resolve(config.appDir, required(config, "icons"));
  const root = config.sourceRoot;
  if (!insideDir(root, fs.realpathSync(icons))) {
    throw new Error(`icons must stay inside the app directory: ${icons}`);
  }
  for (const size of APP_ICON_SIZES) {
    const file = path.join(icons, `app_${size}.png`);
    if (!fs.existsSync(file)) throw new Error(`missing icon: ${file}`);
    fs.copyFileSync(safeFile(root, file), path.join(images, `app_${size}.png`));
  }
  for (const name of ["PACKAGE_ICON.PNG", "PACKAGE_ICON_256.PNG"]) {
    const candidates = [
      path.join(icons, name),
      path.join(path.dirname(icons), name),
      path.join(path.dirname(path.dirname(icons)), name),
    ];
    const file = candidates.find((candidate) => fs.existsSync(candidate));
    if (!file) throw new Error(`missing package icon: ${candidates[0]}`);
    fs.copyFileSync(safeFile(root, file), path.join(target, name));
  }
}

/** "airplay-capture" -> "AirplayCapture", the DSM class name part. */
export function dsmNameFor(id) {
  return String(id)
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join("");
}

/** Bridge version plus the framework commit, so a package on a NAS can be traced back. */
function frameworkVersion() {
  const version = JSON.parse(
    fs.readFileSync(path.join(repo, "bridge", "package.json"), "utf8"),
  ).version;
  try {
    const commit = execFileSync(
      "git",
      ["-C", repo, "describe", "--always", "--dirty", "--abbrev=7", "--match", ""],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    return `${version}+${commit}`;
  } catch {
    return version;
  }
}

function platformFor(arch) {
  if (arch === "x86_64" || arch === "amd64") return { arch: "x86_64", platform: "linux/amd64" };
  if (arch === "armv8" || arch === "arm64") return { arch: "armv8", platform: "linux/arm64" };
  throw new Error(`unsupported arch: ${arch}`);
}

function hashOf(id) {
  let hash = 0;
  for (const character of id) {
    hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  }
  return hash;
}

function controlPortFor(id) {
  return 8799 + (hashOf(id) % 1000);
}

/**
 * Fallback for the app's localhost mapping. Installation selects a random port unless fixed.
 */
function internalPortFor(id) {
  return 18100 + (hashOf(id) % 900);
}

/** The user an image runs as under plain docker run; root when the image declares none. */
function imageUser(image, platform) {
  const user = execFileSync(
    "docker",
    ["image", "inspect", "--platform", platform, "--format", "{{.Config.User}}", image],
    { encoding: "utf8" },
  ).trim();
  return user || "0:0";
}

/**
 * DSM nginx forwards the public prefix to the bridge without a session. No buffering, so audio
 * that the app writes while it is still being made reaches the device as it is written.
 */
function publicLocation(id, controlPort) {
  return [
    "",
    `location ^~ /webman/3rdparty/${id}/public/ {`,
    "    proxy_set_header Host $http_host;",
    "    proxy_set_header X-Real-IP $remote_addr;",
    "    proxy_set_header X-Forwarded-For $remote_addr;",
    "    proxy_set_header X-Forwarded-Proto $scheme;",
    `    proxy_set_header X-Forwarded-Prefix /webman/3rdparty/${id}/public;`,
    "    proxy_http_version 1.1;",
    "    proxy_buffering off;",
    "    proxy_request_buffering off;",
    "    proxy_read_timeout 3600s;",
    "    proxy_intercept_errors off;",
    `    proxy_pass http://127.0.0.1:${controlPort}/__public/;`,
    "}",
  ].join("\n");
}

/**
 * Apps that must sit at the root of an address get ports of their own on DSM's nginx. TLS ends
 * there with DSM's default certificate, which nginx applies to every server block; the bridge
 * still checks every request.
 */
function webPortsServer(webPorts, controlPort) {
  return [
    "server {",
    `    listen ${webPorts.http};`,
    `    listen [::]:${webPorts.http};`,
    `    listen ${webPorts.https} ssl;`,
    `    listen [::]:${webPorts.https} ssl;`,
    "    server_name _;",
    "",
    "    location / {",
    "        proxy_set_header Host $http_host;",
    "        proxy_set_header X-Real-IP $remote_addr;",
    "        proxy_set_header X-Forwarded-For $remote_addr;",
    '        proxy_set_header X-Forwarded-Prefix "";',
    "        proxy_set_header X-Forwarded-Proto $scheme;",
    "        proxy_set_header Upgrade $http_upgrade;",
    '        proxy_set_header Connection "upgrade";',
    "        proxy_http_version 1.1;",
    "        proxy_read_timeout 3600s;",
    "        proxy_request_buffering off;",
    "        proxy_intercept_errors off;",
    `        proxy_pass http://127.0.0.1:${controlPort}/__app/;`,
    "    }",
    "}",
    "",
  ].join("\n");
}

/** Names the ports in DSM's firewall and port forwarding lists. */
function webPortsServices(id, displayName, webPorts) {
  return ["http", "https"]
    .map((scheme) =>
      [
        `[${id}_${scheme}]`,
        `title="${displayName} (${scheme.toUpperCase()})"`,
        `dst.ports="${webPorts[scheme]}/tcp"`,
        'port_forward="yes"',
        `desc="${displayName}"`,
        "",
      ].join("\n"),
    )
    .join("\n");
}

const RESERVED_PORTS = [80, 443, 5000, 5001];

function parseWebPorts(value) {
  if (value === undefined) return null;
  const ports = value && typeof value === "object" ? value : {};
  const { http, https } = ports;
  for (const port of [http, https]) {
    if (!Number.isInteger(port) || port < 1024 || port > 65535 || RESERVED_PORTS.includes(port)) {
      throw new Error("webPorts needs http and https ports from 1024 to 65535, not DSM's own");
    }
  }
  if (http === https) throw new Error("webPorts http and https must differ");
  return { http, https };
}

/**
 * Files the package brings for an unmodified image, such as a settings file, mounted read-only
 * at the given container paths. Keys are container paths, values files next to the app config.
 */
function parseFiles(value, appDir) {
  if (value === undefined) return [];
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("files maps container paths to files next to the app config");
  }
  return Object.entries(value).map(([target, source], index) => {
    if (
      !/^\/[A-Za-z0-9._/-]+$/.test(target) ||
      target.endsWith("/") ||
      target.includes("//") ||
      target.split("/").some((part) => part === "." || part === "..")
    ) {
      throw new Error(`files: ${target} must be an absolute file path in the container`);
    }
    if (typeof source !== "string" || !source) {
      throw new Error(`files: ${target} needs a file next to the app config`);
    }
    const resolved = path.resolve(appDir, source);
    if (path.isAbsolute(source) || !insideDir(path.resolve(appDir), resolved)) {
      throw new Error(`files: ${source} must stay inside the app directory`);
    }
    return {
      target,
      source: resolved,
      name: `${index}-${path.posix.basename(target)}`,
    };
  });
}

function stringList(value, what) {
  if (
    !Array.isArray(value) ||
    !value.length ||
    value.some((item) => typeof item !== "string" || !item)
  ) {
    throw new Error(`${what} must be a list of strings, e.g. ["/bin/sh", "/app/start.sh"]`);
  }
  return value;
}

/** A value inside a Compose file: JSON quoting, and `$` kept literal instead of substituted. */
function composeValue(value) {
  return JSON.stringify(value).replaceAll("$", "$$$$");
}

/**
 * The settings file administrators edit in the window: a path in the data folder, a command that
 * checks a candidate before it is applied ({file} is its path in the container), a command that
 * succeeds once the app is really up after the restart, how long that may take, and a name.
 */
function parseConfigFile(value) {
  if (value === undefined) return null;
  const config = typeof value === "string" ? { path: value } : value;
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new Error(
      "configFile must be a path in the data folder or { path, owner, check, ready, timeout, label }",
    );
  }
  const file = config.path;
  if (
    typeof file !== "string" ||
    !/^[A-Za-z0-9_-][A-Za-z0-9._-]*(\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/.test(file) ||
    file.split("/").some((part) => part === "..")
  ) {
    throw new Error("configFile path must be a file in the data folder, e.g. settings.yaml");
  }
  if (config.owner !== undefined && !parseFileOwner(config.owner)) {
    throw new Error("configFile owner must be numeric UID:GID, e.g. 1000:1000");
  }
  const check = config.check === undefined ? [] : stringList(config.check, "configFile check");
  const ready = config.ready === undefined ? [] : stringList(config.ready, "configFile ready");
  const timeout = config.timeout === undefined ? 600 : config.timeout;
  if (!Number.isInteger(timeout) || timeout < 60 || timeout > 7200) {
    throw new Error("configFile timeout must be whole seconds from 60 to 7200");
  }
  const label =
    typeof config.label === "object" && config.label
      ? { enu: "Settings", ...config.label }
      : { enu: config.label || "Settings", ger: config.label ? undefined : "Einstellungen" };
  for (const text of Object.values(label)) {
    if (text !== undefined && /["\\<>\x00-\x1f\x7f]/.test(text))
      throw new Error("configFile label must be plain text");
  }
  return { file, owner: config.owner || "", check, ready, timeout, label };
}

/**
 * Where to look for newer versions: the published image (default: the packaged one) and the
 * version the package carries (default: its tag), plus where administrators get the new package.
 */
function parseUpdates(value, image) {
  if (value === undefined || value === false) return null;
  const updates = value === true ? {} : value;
  if (!updates || typeof updates !== "object" || Array.isArray(updates)) {
    throw new Error("updates must be true or { image, current, url }");
  }
  const published = String(updates.image || image);
  if (!/^[a-z0-9][a-z0-9._/:-]*$/i.test(published)) {
    throw new Error("updates image must be an image reference such as org/app:1.2.3");
  }
  const tag = published.includes(":") ? published.slice(published.lastIndexOf(":") + 1) : "";
  const current = String(updates.current || tag);
  if (!/^v?\d+(\.\d+){0,3}$/.test(current)) {
    throw new Error("updates needs the image tag to be a release such as 1.2.3, or current");
  }
  const url = String(updates.url || "");
  if (url && !/^https:\/\/[^\s"'<>\\]+$/.test(url)) {
    throw new Error("updates url must be an https address");
  }
  return { image: published, current, url };
}

/** The app runs as the package's own DSM user, so DSM permissions decide what it may access. */
export function packageUser(config) {
  return config.appUser === "package";
}

function run(command, args, options = {}) {
  console.log(`==> ${command} ${args.join(" ")}`);
  execFileSync(command, args, { stdio: "inherit", ...options });
}

function buildBridge(config, platform, skip) {
  if (skip) return;
  run("docker", [
    "buildx",
    "build",
    // Security fixes for the pinned Alpine release can predate a new base image.
    "--no-cache-filter",
    "runtime",
    "--platform",
    platform,
    "--provenance=false",
    "--sbom=false",
    "--load",
    "-t",
    config.bridgeImage,
    path.join(repo, "bridge"),
  ]);
}

/** Runs appBuild with the package's architecture in SPK_ARCH and its Docker platform in SPK_PLATFORM. */
export function buildApp(config, archInfo, skip) {
  if (skip) return;
  if (config.appBuild) {
    console.log(`==> app build: ${config.appBuild}`);
    execSync(config.appBuild, {
      cwd: path.resolve(config.appDir || process.cwd()),
      stdio: "inherit",
      shell: "/bin/sh",
      env: { ...process.env, SPK_ARCH: archInfo.arch, SPK_PLATFORM: archInfo.platform },
    });
    return;
  }
  try {
    execFileSync("docker", ["image", "inspect", config.image], { stdio: "ignore" });
  } catch {
    throw new Error(`app image ${config.image} is not local; set appBuild or build it first`);
  }
}

/**
 * Validates an app config and fills in every derived value. Pure apart from reading texts.json,
 * so tests and --check can use it without Docker.
 */
export function resolve(raw, configDir) {
  const config = { ...raw };
  for (const key of [
    "output",
    "allUsers",
    "identityHeaders",
    "appAuthenticatesRequests",
    "init",
    "hostTimezone",
    "allowHostPaths",
  ]) {
    if (config[key] !== undefined && typeof config[key] !== "boolean")
      throw new Error(`${key} must be a boolean`);
  }
  for (const key of ["internalPort", "controlPort", "containerPort"]) {
    if (config[key] !== undefined && (!Number.isInteger(config[key]) || config[key] < 1))
      throw new Error(`${key} must be a positive integer`);
  }
  // Nested package configs may reference other files in their own checkout (e.g. shared icons).
  const directory = fs.realpathSync(configDir);
  let root = directory;
  while (!fs.existsSync(path.join(root, ".git")) && root !== path.dirname(root))
    root = path.dirname(root);
  config.sourceRoot = root === path.dirname(root) ? directory : root;
  config.appDir = fs.realpathSync(path.resolve(directory, config.appDir || "."));
  if (config.appDir !== config.sourceRoot && !insideDir(config.sourceRoot, config.appDir))
    throw new Error("appDir must stay inside the app checkout");
  for (const field of ["icon", "icons"]) {
    if (config[field] && path.isAbsolute(config[field]))
      throw new Error(`${field} must be relative`);
  }
  const id = required(config, "id");
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) {
    throw new Error("id must be lowercase letters, digits and dashes, e.g. my-app");
  }
  const sensitiveShare = (name) =>
    ["homes", "docker", "web", "surveillance"].includes(name.toLowerCase());
  if (sensitiveShare(id) && config.allowHostPaths !== true)
    throw new Error(`package data share ${id} needs allowHostPaths: true`);
  if (!config.icon && !config.icons) {
    throw new Error("missing config field: icon (an SVG) or icons (a folder of PNGs)");
  }
  const version = required(config, "version");
  if (!/^\d+(\.\d+)*(-\d+)?$/.test(String(version))) {
    throw new Error("version must be a release such as 1.2.3");
  }
  const displayName = required(config, "displayName");
  const description = required(config, "description");
  const maintainer = required(config, "maintainer");
  for (const [key, value] of [
    ["displayName", displayName],
    ["description", description],
    ["maintainer", maintainer],
  ]) {
    // These end up inside JS strings, HTML and INFO; keep them plain text.
    if (/["\\<>\x00-\x1f\x7f]/.test(String(value))) {
      throw new Error(`${key} must not contain quotes, backslashes, angle brackets or newlines`);
    }
  }
  const dsmAppName = config.dsmAppName || dsmNameFor(id);
  if (!/^[A-Za-z][A-Za-z0-9]*$/.test(dsmAppName))
    throw new Error("dsmAppName must be letters and digits");
  const archInfo = platformFor(config.arch || "x86_64");
  const networkMode = config.networkMode || "bridge";
  if (networkMode !== "host" && networkMode !== "bridge") {
    throw new Error("networkMode must be host or bridge");
  }
  config.image = taggedImage(required(config, "image"), "image");
  // Per-app tag: packages built from different framework versions must not retag each other's
  // bridge image, which Container Manager would pick up on the next container recreate.
  config.bridgeImage = taggedImage(config.bridgeImage ?? `${id}-bridge:spk`, "bridgeImage");
  if (canonicalImageTag(config.bridgeImage) === canonicalImageTag(config.image)) {
    throw new Error(
      "image and bridgeImage must use distinct tags; building the bridge would replace the app image",
    );
  }
  const authMode = config.authMode || "token";
  const allowedOrigins = config.allowedOrigins ?? [];
  if (
    !Array.isArray(allowedOrigins) ||
    allowedOrigins.some((origin) => {
      try {
        return !/^https?:\/\//.test(origin) || new URL(origin).origin !== origin;
      } catch {
        return true;
      }
    })
  )
    throw new Error("allowedOrigins must list exact HTTP(S) origins");
  if (authMode === "none" && config.appAuthenticatesRequests !== true)
    throw new Error("authMode none requires appAuthenticatesRequests: true");
  for (const [key, min] of [
    ["sessionSeconds", 60],
    ["oneTimeSeconds", 10],
  ]) {
    if (config[key] !== undefined && (!Number.isSafeInteger(config[key]) || config[key] < min))
      throw new Error(`${key} must be an integer >= ${min}`);
  }
  if (authMode !== "token" && authMode !== "none") {
    throw new Error("authMode must be token or none");
  }
  const showOutput = config.output !== false;
  // A plain string, or one per DSM language: { "enu": "Recordings folder", "ger": "Aufnahmeordner" }.
  const outputLabel =
    typeof config.outputLabel === "object" && config.outputLabel
      ? { enu: "Output folder", ...config.outputLabel }
      : {
          enu: config.outputLabel || "Output folder",
          ger: config.outputLabel ? undefined : "Ausgabeordner",
        };
  for (const value of Object.values(outputLabel)) {
    if (value !== undefined && /["\\<>\x00-\x1f\x7f]/.test(value))
      throw new Error("outputLabel must be plain text");
  }
  const displayNameGer = config.displayNameGer || displayName;
  const descriptionGer = config.descriptionGer || description;
  for (const [key, value] of [
    ["displayNameGer", displayNameGer],
    ["descriptionGer", descriptionGer],
  ]) {
    if (/["\\<>\x00-\x1f\x7f]/.test(String(value))) {
      throw new Error(`${key} must not contain quotes, backslashes, angle brackets or newlines`);
    }
  }
  config.container = config.container || id;
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(config.container)) {
    throw new Error("container must be a Docker container name");
  }
  config.service = config.service || "app";
  if (
    typeof config.service !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(config.service) ||
    config.service === "bridge"
  ) {
    throw new Error("service must be a Compose service name other than bridge");
  }
  config.internalPort = Number(
    config.internalPort || (networkMode === "host" && config.containerPort) || internalPortFor(id),
  );
  config.containerPort = Number(
    config.containerPort || (networkMode === "host" ? config.internalPort : 8080),
  );
  for (const [key, value] of [
    ["internalPort", config.internalPort],
    ["containerPort", config.containerPort],
  ]) {
    if (!Number.isInteger(value) || value < 1 || value > 65535) {
      throw new Error(`${key} must be a port from 1 to 65535`);
    }
  }
  if (networkMode === "host" && config.internalPort !== config.containerPort) {
    throw new Error("host networking requires internalPort == containerPort");
  }
  if (config.internalPort < 1024 || RESERVED_PORTS.includes(config.internalPort))
    throw new Error("internalPort must be at least 1024 and not DSM's own");
  if (config.defaultPort !== undefined && Number(config.defaultPort) !== 0) {
    // The app is reached through DSM's own nginx only; a bridge port of its own would only
    // open another port. Apps that need one for their own clients publish it themselves.
    throw new Error("defaultPort is no longer supported; the app is served on DSM's ports only");
  }
  // Empty: the package's own shared folder, on whichever volume DSM created it (see bridge-env).
  config.dataDir = config.dataDir ? String(config.dataDir) : "";
  if (config.dataDir) {
    const normalized = path.posix.normalize(config.dataDir);
    const ownShare = `/var/packages/${id}/shares/${id}`;
    const inOwnShare = normalized === ownShare || normalized.startsWith(`${ownShare}/`);
    if (
      !/^\/[A-Za-z0-9._/-]+$/.test(config.dataDir) ||
      config.dataDir.includes("//") ||
      (!inOwnShare && !/^\/volume\d+\/[A-Za-z0-9][A-Za-z0-9._-]*(?:\/|$)/.test(normalized))
    ) {
      throw new Error("dataDir must be a folder below a volume, not a system directory");
    }
    if (!inOwnShare && config.allowHostPaths !== true) {
      throw new Error("dataDir outside the package share needs allowHostPaths: true");
    }
    config.dataDir = normalized;
  }
  const dataDirDefault = config.dataDir || `/var/packages/${id}/shares/${id}`;
  // The folder lives in a shared folder that DSM creates when it is missing (like Synology's own
  // media apps do with "music"), so packages never make plain directories nobody can see.
  // outputParent/defaultOutputDir are the older way to say the same.
  config.outputShare =
    config.outputShare ||
    (config.outputParent
      ? path.posix.basename(config.outputParent)
      : config.defaultOutputDir
        ? path.posix.basename(path.posix.dirname(config.defaultOutputDir))
        : `${id}-output`);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(config.outputShare))
    throw new Error("outputShare must be a share name");
  if (config.outputShare === id)
    throw new Error("outputShare must differ from id, the package's own share");
  if (sensitiveShare(config.outputShare) && config.allowHostPaths !== true) {
    throw new Error(`outputShare ${config.outputShare} needs allowHostPaths: true`);
  }
  config.outputParent = `/volume1/${config.outputShare}`;
  if (config.outputSubdir !== undefined) {
    config.outputSubdir = String(config.outputSubdir);
  }
  config.defaultOutputDir = `${config.outputParent}/${
    config.outputSubdir ||
    (config.defaultOutputDir ? path.posix.basename(config.defaultOutputDir) : id)
  }`;
  config.outputContainerRoot = config.outputContainerRoot || "/output-parent";
  // Named per package: apps whose folders share a parent must not repoint each other's link.
  config.outputLink = config.outputLink || `.${id}-folder`;
  if (config.outputHostRoot && config.outputHostRoot !== "/host-output")
    throw new Error("outputHostRoot is reserved for the bridge");
  config.outputHostRoot = "/host-output";
  config.outputSubdir = config.outputSubdir || path.basename(config.defaultOutputDir);
  for (const [key, value] of [
    ["outputSubdir", config.outputSubdir],
    ["outputLink", config.outputLink],
  ]) {
    if (
      !/^[A-Za-z0-9._-]+$/.test(value) ||
      value === "." ||
      value === ".." ||
      value.includes("..")
    ) {
      throw new Error(`${key} must be a single folder name`);
    }
  }
  for (const [key, value] of [
    ["outputContainerRoot", config.outputContainerRoot],
    ["outputHostRoot", config.outputHostRoot],
  ]) {
    if (
      !/^\/[A-Za-z0-9._/-]+$/.test(value) ||
      value.includes("//") ||
      value.split("/").includes("..")
    ) {
      throw new Error(`${key} must be an absolute container path`);
    }
  }
  config.controlPort = Number(config.controlPort || controlPortFor(id));
  if (config.controlPort === config.internalPort || RESERVED_PORTS.includes(config.controlPort))
    throw new Error("controlPort must differ from internalPort and DSM's own ports");
  if (
    !Number.isInteger(config.controlPort) ||
    config.controlPort < 1024 ||
    config.controlPort > 65535
  ) {
    throw new Error("controlPort must be a port from 1024 to 65535");
  }
  config.ui = config.ui || {};
  for (const key of ["width", "height"]) {
    if (config.ui[key] !== undefined) {
      const value = Number(config.ui[key]);
      if (!Number.isInteger(value) || value < 1 || value > 10000) {
        throw new Error(`ui.${key} must be a whole number from 1 to 10000`);
      }
      config.ui[key] = value;
    }
  }
  config.files = parseFiles(config.files, config.appDir);
  const command = config.command === undefined ? null : stringList(config.command, "command");
  const configFile = parseConfigFile(config.configFile);
  const overlaps = (a, b) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
  if (
    showOutput &&
    (config.outputSubdir === config.outputLink ||
      config.outputContainerRoot === "/" ||
      path.posix.resolve(config.outputContainerRoot) !== config.outputContainerRoot ||
      overlaps(config.outputContainerRoot, "/data"))
  )
    throw new Error("output mount or link conflicts with another path");
  for (const { target } of config.files) {
    if (configFile && overlaps(target, `/data/${configFile.file}`))
      throw new Error("files must not shadow the editable configFile");
    if (
      target === "/data" ||
      (config.identityHeaders && overlaps(target, "/data/.bridge-secret")) ||
      (showOutput && overlaps(target, config.outputContainerRoot)) ||
      config.files.some((other) => other.target !== target && overlaps(other.target, target))
    )
      throw new Error(`files mount conflict at ${target}`);
  }
  const updates = parseUpdates(config.updates, config.image);
  config.updates = updates;
  const webPorts = parseWebPorts(config.webPorts);
  if (
    webPorts &&
    [config.internalPort, config.controlPort].some(
      (port) => port === webPorts.http || port === webPorts.https,
    )
  ) {
    throw new Error("webPorts must differ from internalPort and controlPort");
  }

  // App paths that devices on the network fetch without a DSM session; see bridge/src/public.mjs.
  const publicPaths = config.publicPaths || [];
  if (
    !Array.isArray(publicPaths) ||
    publicPaths.some(
      (item) =>
        typeof item !== "string" ||
        !/^\/[A-Za-z0-9._~\/-]*$/.test(item) ||
        item === "/" ||
        item.includes("//") ||
        item.split("/").some((part) => part === "." || part === ".."),
    )
  ) {
    throw new Error(
      "publicPaths must be app paths such as /media/ (a trailing slash allows everything below)",
    );
  }
  const publicCookies = config.publicCookies || [];
  if (
    !Array.isArray(publicCookies) ||
    publicCookies.some((name) => typeof name !== "string" || !/^[A-Za-z0-9_.-]+$/.test(name))
  ) {
    throw new Error('publicCookies must be cookie names, e.g. ["csrftoken"]');
  }
  // These cookies belong to DSM or to a bridge session. Forwarding them to an app on a public
  // path would hand it a DSM or another package's session.
  if (publicCookies.some((name) => protectedCookie(name))) {
    throw new Error("publicCookies must not name DSM or bridge session cookies");
  }
  const publicPrefix = `/webman/3rdparty/${id}/public`;

  let appPath = String(config.appPath || "/");
  if (!appPath.startsWith("/")) appPath = `/${appPath}`;
  if (!appPath.endsWith("/")) appPath = `${appPath}/`;
  if (
    !/^\/[A-Za-z0-9._~/-]*$/.test(appPath) ||
    appPath.includes("//") ||
    appPath.split("/").some((part) => part === "." || part === "..")
  ) {
    throw new Error("appPath must be an absolute web path");
  }
  if (
    config.appEnv !== undefined &&
    (!config.appEnv || typeof config.appEnv !== "object" || Array.isArray(config.appEnv))
  )
    throw new Error("appEnv must be an object");
  for (const [key, value] of Object.entries(config.appEnv || {})) {
    if (!["string", "boolean", "number"].includes(typeof value))
      throw new Error(`appEnv ${key} needs a string, number or boolean`);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(`appEnv key ${key} is not an environment variable name`);
    }
  }

  const defaultContainerOutput = `${config.outputContainerRoot}/${config.outputLink}`;
  const appEnv = {
    APP_PORT: `\${APP_CONTAINER_PORT:-${config.containerPort}}`,
    ...(showOutput
      ? { APP_OUTPUT_DIR: `\${APP_OUTPUT_CONTAINER_DIR:-${defaultContainerOutput}}` }
      : {}),
    APP_DATA_DIR: "/data",
    // Where devices on the network reach the public paths: the NAS address on DSM's HTTP port.
    ...(publicPaths.length ? { APP_PUBLIC_URL: "${APP_PUBLIC_URL:-}" } : {}),
    // DSM's time zone (Control Panel > Regional Options) by name; preinst reads it from the NAS.
    ...(config.hostTimezone === false ? {} : { TZ: "${APP_TZ:-Etc/UTC}" }),
  };
  for (const [key, value] of Object.entries(config.appEnv || {})) {
    // Older packages include a literal Compose fallback, e.g. a default output path.
    // Never let Compose expand arbitrary host variables or nested defaults.
    appEnv[key] = String(value)
      .replace(
        /\$(?!\{APP_(?:CONTAINER_PORT|INTERNAL_PORT|PUBLIC_URL|OUTPUT_CONTAINER_DIR)(?::-[^${}]*)?\})/g,
        "$$$$",
      )
      .replaceAll("${APP_CONTAINER_PORT}", `\${APP_CONTAINER_PORT:-${config.containerPort}}`)
      .replaceAll("${APP_PUBLIC_URL}", "${APP_PUBLIC_URL:-}")
      .replaceAll("${APP_INTERNAL_PORT}", `\${APP_INTERNAL_PORT:-${config.internalPort}}`)
      .replaceAll(
        "${APP_OUTPUT_CONTAINER_DIR}",
        `\${APP_OUTPUT_CONTAINER_DIR:-${defaultContainerOutput}}`,
      );
  }
  const appEnvironment = Object.entries(appEnv)
    .map(([key, value]) => `      ${key}: ${JSON.stringify(String(value))}`)
    .join("\n");
  const network = networkMode === "host" ? "    network_mode: host" : "";
  const ports =
    networkMode === "host"
      ? ""
      : [
          "    ports:",
          `      - "127.0.0.1:\${APP_INTERNAL_PORT:-${config.internalPort}}:\${APP_CONTAINER_PORT:-${config.containerPort}}"`,
        ].join("\n");

  // Apps without an output folder get no share mounted at all, and neither does their bridge.
  // Through DSM's per-package link, so the share is found on whichever volume it lives.
  const shareLink = `/var/packages/${id}/shares/${config.outputShare}`;
  const outputVolume = (target) => (showOutput ? `      - ${shareLink}:${target}` : "");
  const outputShareResource = showOutput
    ? `,\n      {\n        "name": ${JSON.stringify(config.outputShare)},\n        "permission": {},\n        "once": true\n      }`
    : "";

  const values = {
    id,
    version,
    displayName,
    description,
    maintainer,
    dsmAppName,
    image: config.image,
    bridgeImage: config.bridgeImage,
    container: config.container,
    hostPort: config.internalPort,
    fixedInternalPort:
      raw.internalPort || (networkMode === "host" && raw.containerPort) ? config.internalPort : "",
    fixedControlPort: raw.controlPort ? config.controlPort : "",
    reservedPorts: RESERVED_PORTS.join(" "),
    webPortList: webPorts ? `${webPorts.http} ${webPorts.https}` : "",
    hostNetwork: networkMode === "host",
    containerPort: config.containerPort,
    dataDir: config.dataDir,
    dataDirDefault,
    defaultOutputDir: config.defaultOutputDir,
    defaultOutputDirJson: JSON.stringify(config.defaultOutputDir).slice(1, -1),
    appTitle: composeValue(displayName),
    appPath,
    allUsers: config.allUsers === true ? "true" : "false",
    authMode,
    allowedOrigins: composeValue(JSON.stringify(allowedOrigins)),
    showOutput: showOutput ? "true" : "false",
    identityHeaders: config.identityHeaders === true ? "true" : "false",
    // DSM replaces its user database on every change, so the directory is mounted, read-only.
    userDbFile: config.identityHeaders === true ? "/run/host-etc/synouser.conf" : "",
    bridgeUserDbVolume: config.identityHeaders === true ? "      - /etc:/run/host-etc:ro" : "",
    outputLabelJson: scriptJson(outputLabel),
    texts: scriptJson(JSON.parse(fs.readFileSync(path.join(here, "texts.json"), "utf8"))),
    displayNameGer,
    descriptionGer,
    oneTimeSeconds: config.oneTimeSeconds || 60,
    sessionSeconds: config.sessionSeconds || 28800,
    controlPort: config.controlPort,
    service: config.service,
    outputParent: config.outputParent,
    outputContainerRoot: config.outputContainerRoot,
    outputHostRoot: config.outputHostRoot,
    outputSubdir: config.outputSubdir,
    outputLink: config.outputLink,
    networkMode: network,
    ports,
    appUser: "",
    // docker run --init: a minimal init reaps the app's orphaned child processes.
    appInit: config.init === true ? "    init: true" : "",
    packageUser: packageUser(config) ? "true" : "false",
    publicPaths: publicPaths.join(","),
    // With ports of its own the app serves its public paths there, at the root; else under
    // a prefix on DSM's ports.
    publicPrefix: publicPaths.length && !webPorts ? publicPrefix : "",
    publicPort: publicPaths.length && webPorts ? webPorts.http : "",
    publicLocation: publicPaths.length && !webPorts ? publicLocation(id, config.controlPort) : "",
    publicCookies: publicCookies.join(","),
    // With ports of its own the app is at the root of another address on the same host. Cookies
    // do not tell ports apart, so each package's session cookie gets its own name.
    webPortsJson: scriptJson(webPorts),
    ownOrigin: webPorts ? "true" : "false",
    proxyPrefix: webPorts ? "" : `/webman/3rdparty/${id}/proxy`,
    cookiePath: webPorts ? "/" : `/webman/3rdparty/${id}/proxy/`,
    sessionCookie: webPorts ? `dsm_bridge_session_${id}` : "dsm_bridge_session",
    webPortsServer: webPorts ? webPortsServer(webPorts, config.controlPort) : "",
    webPortsServices: webPorts ? webPortsServices(id, displayName, webPorts) : "",
    nginxResource: webPorts
      ? [
          "{",
          '          "type": "server",',
          '          "relpath": "config/server.bridge.conf",',
          '          "ports": [',
          `            { "port": ${webPorts.http}, "protocol": "tcp", "schema": "http" },`,
          `            { "port": ${webPorts.https}, "protocol": "tcp", "schema": "https" }`,
          "          ]",
          "        }",
        ].join("\n")
      : '{ "type": "dsm", "relpath": "config/dsm.bridge.conf" }',
    portConfigResource: webPorts
      ? `,\n  "port-config": {\n    "protocol-file": "config/${id}.sc"\n  }`
      : "",
    // An app running as the package user may read and write its own share; nothing else.
    dataSharePermission: JSON.stringify(packageUser(config) ? { rw: [id] } : {}),
    frameworkVersion: frameworkVersion(),
    appEnvironment,
    appOutputVolume: outputVolume(config.outputContainerRoot),
    appCommand: command ? `    command: ${composeValue(command)}` : "",
    updatesImage: updates ? updates.image : "",
    updatesCurrent: updates ? updates.current : "",
    updatesUrl: updates ? composeValue(updates.url).slice(1, -1) : "",
    updatesEnabled: updates ? "true" : "false",
    configFile: configFile ? configFile.file : "",
    configOwner: configFile ? configFile.owner : "",
    configCheck: composeValue(JSON.stringify(configFile ? configFile.check : [])),
    configReady: composeValue(JSON.stringify(configFile ? configFile.ready : [])),
    configTimeout: configFile ? configFile.timeout : 600,
    configLabelJson: scriptJson(configFile ? configFile.label : null),
    appFileVolumes: config.files
      .map((file) => `      - /var/packages/${id}/target/files/${file.name}:${file.target}:ro`)
      .join("\n"),
    bridgeOutputVolume: showOutput ? outputVolume(config.outputHostRoot) : "",
    outputShare: config.outputShare,
    outputShareResource,
    width: config.ui.width || 1200,
    height: config.ui.height || 800,
  };
  // The app user line is filled in after the app build, from the image itself (see imageUser).
  return { config, values, archInfo };
}

/** Renders every template with the given values; throws on a missing value. */
export function renderTemplates(values, target) {
  copyTree(templateDir, target, values);
  if (values.webPortsServer) fs.rmSync(path.join(target, "config/dsm.bridge.conf"));
}

/** --check: renders the package without Docker and reports what it would build. */
function check(config, values, archInfo) {
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), "dsm-bridge-check-"));
  try {
    renderTemplates({ ...values, appUser: packageUser(config) ? "" : '    user: "0:0"' }, stage);
    validateUiScripts(stage);
    validateCompose(stage);
    for (const file of ["conf/resource", "conf/privilege", "ui/config"]) {
      JSON.parse(fs.readFileSync(path.join(stage, file), "utf8"));
    }
    for (const script of fs.readdirSync(path.join(stage, "scripts"))) {
      execFileSync("sh", ["-n", path.join(stage, "scripts", script)]);
    }
    for (const cgi of UI_SCRIPTS) {
      execFileSync("sh", ["-n", path.join(stage, "ui", cgi)]);
    }
    for (const file of config.files) safeFile(config.appDir, file.source);
    if (config.icon) {
      safeFile(config.sourceRoot, path.resolve(config.appDir, config.icon));
    } else {
      copyIcons(config, path.join(stage, "icons-check"));
    }
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
  if (config.authMode === "none") {
    console.warn(
      `WARNING: ${values.id} uses authMode "none": anyone who can reach DSM nginx can open the app by URL. The app must authenticate every request itself.`,
    );
  }
  console.log(`${values.id} ${values.version} (${archInfo.arch}) is valid`);
  for (const key of [
    "displayName",
    "dsmAppName",
    "image",
    "container",
    "hostPort",
    "containerPort",
    "dataDirDefault",
    "outputParent",
    "defaultOutputDir",
    "allUsers",
    "authMode",
    "identityHeaders",
    "frameworkVersion",
  ]) {
    console.log(`  ${key.padEnd(16)} ${values[key]}`);
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const configPath = path.resolve(options.config);
  const raw = JSON.parse(fs.readFileSync(configPath, "utf8"));
  // One app.json, one package per architecture.
  if (options.arch) raw.arch = options.arch;
  const { config, values, archInfo } = resolve(raw, path.dirname(configPath));
  if (options.check) {
    check(config, values, archInfo);
    return;
  }
  if (config.authMode === "none") {
    console.warn(
      `WARNING: ${values.id} uses authMode "none": anyone who can reach DSM nginx can open the app by URL. The app must authenticate every request itself.`,
    );
  }
  const { id } = values;

  buildApp(config, archInfo, options.skipAppBuild);
  buildBridge(config, archInfo.platform, options.skipBridgeBuild);
  // Container Manager runs every service without an explicit user as the package's own DSM
  // user, so official images that start as root (nginx, most databases) fail on their first
  // mkdir. Always state the user: the configured one, else the image's own, as docker run would.
  // "package": no user line, so Container Manager runs the app as the package's own DSM user.
  if (packageUser(config)) {
    values.appUser = "";
    console.log(`==> app runs as the package user ${id}`);
  } else {
    const user = config.appUser
      ? String(config.appUser)
      : imageUser(config.image, archInfo.platform);
    values.appUser = `    user: ${JSON.stringify(user)}`;
    console.log(`==> app runs as ${user}`);
  }

  const stage = fs.mkdtempSync(path.join(os.tmpdir(), "dsm-bridge-"));
  try {
    await assemblePackage(config, values, archInfo, options, stage);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

/** Write beside the destination so publication is a single rename on the same filesystem. */
export function publishPackage(output, write) {
  const stage = fs.mkdtempSync(path.join(path.dirname(output), ".spk-"));
  try {
    const staged = path.join(stage, path.basename(output));
    write(staged);
    fs.renameSync(staged, output);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

async function assemblePackage(config, values, archInfo, options, stage) {
  const { id, version } = values;
  const payload = path.join(stage, "payload");
  const pkg = path.join(stage, "spk");
  fs.mkdirSync(path.join(payload, "docker"), { recursive: true });
  fs.mkdirSync(pkg, { recursive: true });

  renderTemplates(values, payload);
  validateUiScripts(payload);
  validateCompose(payload);
  copyIcons(config, payload);
  fs.mkdirSync(path.join(payload, "files"), { recursive: true });
  for (const file of config.files) {
    fs.copyFileSync(safeFile(config.appDir, file.source), path.join(payload, "files", file.name));
    fs.chmodSync(path.join(payload, "files", file.name), 0o644);
  }

  fs.writeFileSync(
    path.join(payload, "INFO"),
    render(fs.readFileSync(path.join(payload, "INFO"), "utf8"), values).replace(
      "__ARCH__",
      archInfo.arch,
    ),
  );
  fs.chmodSync(path.join(payload, "INFO"), 0o644);

  // DSM's app-portal worker looks the registration up by the package name.
  for (const extension of ["json", "mustache"]) {
    fs.renameSync(
      path.join(payload, "config", `portal.${extension}`),
      path.join(payload, "config", `${id}.${extension}`),
    );
  }
  if (values.ownOrigin === "true") {
    fs.renameSync(
      path.join(payload, "config", "ports.sc"),
      path.join(payload, "config", `${id}.sc`),
    );
  } else {
    fs.rmSync(path.join(payload, "config", "ports.sc"));
    fs.rmSync(path.join(payload, "config", "server.bridge.conf"));
  }
  fs.copyFileSync(path.join(payload, "compose.yml"), path.join(payload, "docker", "compose.yml"));
  fs.rmSync(path.join(payload, "compose.yml"));
  fs.writeFileSync(
    path.join(payload, "docker", ".env"),
    [
      `APP_IMAGE=${config.image}`,
      `BRIDGE_IMAGE=${config.bridgeImage}`,
      `APP_CONTAINER=${config.container}`,
      `APP_DATA_DIR=${values.dataDirDefault}`,
      `APP_INTERNAL_PORT=${config.internalPort}`,
      `APP_CONTAINER_PORT=${config.containerPort}`,
      `BRIDGE_CONTROL_PORT=${config.controlPort}`,
      `APP_OUTPUT_PARENT=${config.outputParent}`,
      `APP_OUTPUT_DIR=${config.defaultOutputDir}`,
      `APP_OUTPUT_CONTAINER_DIR=${config.outputContainerRoot}/${config.outputLink}`,
      "",
    ].join("\n"),
    { mode: 0o600 },
  );

  console.log("==> saving images");
  const imageTar = path.join(payload, "image.tar");
  // With the containerd image store, docker save exports the build machine's platform unless
  // told otherwise; an arm64 image in an x86_64 package never starts on the NAS.
  run("docker", [
    "save",
    "--platform",
    archInfo.platform,
    config.image,
    config.bridgeImage,
    "-o",
    imageTar,
  ]);
  await prepareImageArchive(imageTar, archInfo.platform, stage, [config.image, config.bridgeImage]);

  for (const script of fs.readdirSync(path.join(payload, "scripts"))) {
    fs.chmodSync(path.join(payload, "scripts", script), 0o755);
  }
  for (const cgi of UI_SCRIPTS) {
    fs.chmodSync(path.join(payload, "ui", cgi), 0o755);
  }

  // The package root carries INFO, scripts and conf; package.tgz carries the
  // docker project, the UI payload and the DSM nginx config.
  fs.cpSync(path.join(payload, "scripts"), path.join(pkg, "scripts"), { recursive: true });
  fs.cpSync(path.join(payload, "conf"), path.join(pkg, "conf"), { recursive: true });
  fs.copyFileSync(path.join(payload, "INFO"), path.join(pkg, "INFO"));
  fs.copyFileSync(path.join(payload, "PACKAGE_ICON.PNG"), path.join(pkg, "PACKAGE_ICON.PNG"));
  fs.copyFileSync(
    path.join(payload, "PACKAGE_ICON_256.PNG"),
    path.join(pkg, "PACKAGE_ICON_256.PNG"),
  );

  const packageTgz = path.join(pkg, "package.tgz");
  const tarEnv = { ...process.env, COPYFILE_DISABLE: "1" };
  run("tar", ["-C", payload, "-czf", packageTgz, "image.tar", "docker", "ui", "config", "files"], {
    env: tarEnv,
  });

  const outputDir = path.resolve(options.output || path.join(here, "dist"));
  fs.mkdirSync(outputDir, { recursive: true });
  const output = path.join(outputDir, `${id}-${version}-${archInfo.arch}.spk`);
  publishPackage(output, (staged) =>
    run(
      "tar",
      [
        "-C",
        pkg,
        "-cf",
        staged,
        "INFO",
        "package.tgz",
        "PACKAGE_ICON.PNG",
        "PACKAGE_ICON_256.PNG",
        "scripts",
        "conf",
      ],
      { env: tarEnv },
    ),
  );

  console.log(`wrote ${output} (${(fs.statSync(output).size / 1024 / 1024).toFixed(1)} MB)`);
  const checksum = execFileSync("shasum", ["-a", "256", output], { encoding: "utf8" }).trim();
  console.log(checksum);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    console.error(`generate: ${error.message}`);
    process.exit(1);
  }
}
