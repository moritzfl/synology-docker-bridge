import fs from "node:fs";
import { parsePublicPaths } from "./public.mjs";

function integer(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Where the output share really is, e.g. /volume2/music. DSM links each of a package's shares
 * under /var/packages/<id>/shares; the link's target names the volume.
 */
export function shareRoot(link, readlink = fs.readlinkSync) {
  if (!link) {
    return "";
  }
  try {
    const target = readlink(link);
    return /^\/volume[^/]*\/[^/]+$/.test(target) ? target.replace(/\/+$/, "") : "";
  } catch {
    return "";
  }
}

function list(value, name) {
  try {
    const parsed = JSON.parse(value || "[]");
    if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string" && item))
      return parsed;
  } catch {}
  // Invalid commands must not silently disable validation or change the readiness policy.
  throw new Error(`${name} must be a JSON list of non-empty strings`);
}

export function loadConfig(env = process.env) {
  const tokenFile = env.BRIDGE_TOKEN_FILE || "/run/bridge/token";
  const token =
    env.BRIDGE_TOKEN || (fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, "utf8").trim() : "");
  const container = env.BRIDGE_CONTAINER || env.BRIDGE_SERVICE || "app";
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(container)) {
    throw new Error("BRIDGE_CONTAINER must be a Docker container name");
  }
  return {
    token,
    tokenFile,
    controlPort: integer(env.BRIDGE_CONTROL_PORT, 8799),
    dockerSocket: env.BRIDGE_DOCKER_SOCKET || "/var/run/docker.sock",
    container,
    envFile: env.BRIDGE_ENV_FILE || "/compose/.env",
    stateEnvFile: env.BRIDGE_STATE_ENV || "",
    outputKey: env.BRIDGE_OUTPUT_KEY || "APP_OUTPUT_DIR",
    outputContainerKey: env.BRIDGE_OUTPUT_CONTAINER_KEY || "APP_OUTPUT_CONTAINER_DIR",
    outputContainerRoot: env.BRIDGE_OUTPUT_CONTAINER_ROOT || "/output-parent",
    outputLink: env.BRIDGE_OUTPUT_LINK || ".bridge-current",
    containerManagerDir: env.BRIDGE_CONTAINER_MANAGER_DIR || "",
    imageStateFile: env.BRIDGE_IMAGE_STATE || "",
    internalPort: integer(env.BRIDGE_INTERNAL_PORT, 8080),
    allowedRoot: shareRoot(env.BRIDGE_SHARE_LINK) || env.BRIDGE_ALLOWED_ROOT || "/volume1",
    outputSubdir: env.BRIDGE_OUTPUT_SUBDIR || "",
    hostRoot: env.BRIDGE_HOST_ROOT || "/host/volume1",
    defaultOutputDir: env.BRIDGE_DEFAULT_OUTPUT_DIR || "/volume1/music",
    appTitle: env.BRIDGE_APP_TITLE || "Docker app",
    appPath: env.BRIDGE_APP_PATH || "/",
    authMode: env.BRIDGE_AUTH || "token",
    allowedOrigins: list(env.BRIDGE_ALLOWED_ORIGINS, "BRIDGE_ALLOWED_ORIGINS"),
    output: env.BRIDGE_OUTPUT !== "false",
    oneTimeSeconds: integer(env.BRIDGE_ONE_TIME_SECONDS, 60),
    sessionSeconds: integer(env.BRIDGE_SESSION_SECONDS, 28800),
    verifySeconds: integer(env.BRIDGE_VERIFY_SECONDS, 1800),
    identityHeaders: env.BRIDGE_IDENTITY_HEADERS === "true",
    // DSM's user database, for the email addresses of local DSM users.
    userDbFile: env.BRIDGE_USER_DB || "",
    frameworkVersion: env.BRIDGE_FRAMEWORK_VERSION || "",
    // The app's data folder as the bridge sees it, and DSM's links to the package's shares.
    dataDir: env.BRIDGE_DATA_DIR || "",
    sharesDir: env.BRIDGE_SHARES_DIR || "",
    publicPaths: parsePublicPaths(env.BRIDGE_PUBLIC_PATHS),
    // The app's own cookies that visitors without a session keep on public paths, e.g. a CSRF
    // cookie; every other cookie is removed there.
    publicCookies: String(env.BRIDGE_PUBLIC_COOKIES || "")
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean),
    // The app is at the root of an address of its own (webPorts) rather than under DSM's.
    ownOrigin: env.BRIDGE_OWN_ORIGIN === "true",
    prefix: env.BRIDGE_PROXY_PREFIX || "",
    sessionCookie: env.BRIDGE_SESSION_COOKIE || "dsm_bridge_session",
    sessionCookieBase: env.BRIDGE_SESSION_COOKIE_BASE || "dsm_bridge_session",
    appId: env.BRIDGE_APP_ID || "",
    dsmHttpPort: integer(env.BRIDGE_DSM_HTTP_PORT, 5000),
    dsmHttpsPort: integer(env.BRIDGE_DSM_HTTPS_PORT, 5001),
    // The app's settings file in its data folder, which administrators edit in the window.
    configFile: env.BRIDGE_CONFIG_FILE || "",
    configOwner: env.BRIDGE_CONFIG_OWNER || "",
    configCheck: list(env.BRIDGE_CONFIG_CHECK, "BRIDGE_CONFIG_CHECK"),
    configReady: list(env.BRIDGE_CONFIG_READY, "BRIDGE_CONFIG_READY"),
    configSettleSeconds: integer(env.BRIDGE_CONFIG_SETTLE_SECONDS, 30),
    configTimeoutSeconds: integer(env.BRIDGE_CONFIG_TIMEOUT_SECONDS, 600),
    configStateFile: env.BRIDGE_CONFIG_STATE || "",
    // The published image to look for newer versions of, the version the package carries, and
    // where administrators get the new package.
    updatesImage: env.BRIDGE_UPDATES_IMAGE || "",
    updatesCurrent: env.BRIDGE_UPDATES_CURRENT || "",
    updatesUrl: env.BRIDGE_UPDATES_URL || "",
    updatesStateFile: env.BRIDGE_UPDATES_STATE || "",
  };
}
