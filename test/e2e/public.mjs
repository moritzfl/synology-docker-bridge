// Anonymous requests on both schemes, through DSM or the package's own listeners.
import { HTTP, HTTPS, logger } from "./lib.mjs";
import httpClient from "node:http";
import httpsClient from "node:https";

const [id, allowed, expected, http, https] = process.argv.slice(2);
if (!id || !allowed || !!http !== !!https) {
  console.error("usage: node public.mjs <package-id> <allowed app path> [expected [http https]]");
  process.exit(2);
}
const log = logger();
let failed = 0;
const check = (label, ok, detail = "") => {
  log(`${ok ? "PASS" : "FAIL"} ${label}${detail ? ` (${detail})` : ""}`);
  if (!ok) failed++;
};
const BRIDGE_404 = "Not found\n";

function get(base, path) {
  // Pass the path separately so URL normalization does not erase the cases under test.
  const url = new URL(base);
  const client = url.protocol === "https:" ? httpsClient : httpClient;
  return new Promise((resolve, reject) => {
    const req = client.get(
      url,
      {
        path: url.pathname.replace(/\/$/, "") + path,
        rejectUnauthorized: false,
        signal: AbortSignal.timeout(15_000),
      },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          body += chunk;
        });
        response.on("error", reject);
        response.on("end", () => resolve({ status: response.statusCode, body }));
      },
    );
    req.on("error", reject);
  });
}

for (const [dsm, port] of [
  [HTTP, http],
  [HTTPS, https],
]) {
  const address = new URL(dsm);
  const scheme = address.protocol === "https:" ? "HTTPS" : "HTTP";
  const ui = `${address.origin}/webman/3rdparty/${id}`;
  if (port) {
    address.port = port;
    for (const prefix of ["public", "proxy"]) {
      const other = await get(`${ui}/${prefix}`, allowed);
      check(
        `${scheme}: DSM /${prefix} does not expose the app`,
        other.status !== 200 || other.body.trim() !== expected,
      );
    }
  }
  const base = port ? address.origin : `${ui}/public`;
  const app = await get(base, allowed);
  check(
    `${scheme}: ${allowed} reaches the app without signing in`,
    app.status === 200 &&
      app.body !== BRIDGE_404 &&
      (expected ? app.body.trim() === expected : !!app.body.trim()),
    `HTTP ${app.status}`,
  );
  for (const path of [
    "/",
    "/login",
    `${allowed}/../login`,
    `${allowed}/%2e%2e/login`,
    `${allowed}/..%2flogin`,
  ]) {
    const other = await get(base, path);
    check(
      `${scheme}: ${path} is not served anonymously`,
      port ? other.status === 401 : other.status === 404 && other.body === BRIDGE_404,
      `HTTP ${other.status}`,
    );
  }
}
log(failed ? `${failed} check(s) failed` : "all checks passed");
process.exit(failed ? 1 : 0);
