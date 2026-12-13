// On a disposable Virtual DSM, verify a package upgrade preserves its bridge config and data share.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { guest, packageInfo, vmContainer } from "./lib.mjs";

const [before, after] = process.argv.slice(2);
if (!before || !after) {
  console.error("usage: node upgrade.mjs <old-demo.spk> <new-demo.spk>");
  process.exit(2);
}
const oldPackage = packageInfo(before);
const newPackage = packageInfo(after);
assert.equal(oldPackage.id, "dsm-nginx-demo");
assert.equal(newPackage.id, oldPackage.id);
assert.notEqual(newPackage.version, oldPackage.version, "use two distinct versions");
const container = vmContainer();
const install = (spk) =>
  execFileSync(process.execPath, [fileURLToPath(new URL("./install.mjs", import.meta.url)), spk], {
    stdio: "inherit",
    env: { ...process.env, E2E_DSM_CONTAINER: container },
  });
const root = `/var/packages/${oldPackage.id}`;
const share = `${root}/shares/${oldPackage.id}`;
const marker = `${share}/bridge-upgrade-${randomUUID()}`;
const config = () =>
  guest(`grep -E '^APP_(DATA_DIR|OUTPUT_)' '${root}/var/app.env'`).trim().split("\n").sort();

install(before);
const internalPort = () => guest(`cat '${root}/var/internal-port'`).trim();
const oldPort = internalPort();
const expected = config();
assert.ok(expected.some((line) => line.startsWith("APP_DATA_DIR=")));
guest(`printf '%s\\n' 'bridge upgrade keep me' > '${marker}'`);
try {
  install(after);
  const internal = internalPort();
  const port = guest(`sed -n 's/^APP_CONTAINER_PORT=//p' '${root}/var/app.env'`).trim();
  const host = JSON.parse(guest(`docker inspect --format '{{json .HostConfig}}' ${newPackage.id}`));
  if (host.NetworkMode === "host") {
    assert.equal(port, internal, "host-network app uses the current internal port");
  } else {
    assert.notEqual(internal, oldPort, "do not reclaim the old private Docker mapping");
    assert.ok(
      host.PortBindings[`${port}/tcp`]?.some(
        (binding) => binding.HostIp === "127.0.0.1" && binding.HostPort === internal,
      ),
      "persisted container port matches the new Docker mapping",
    );
  }
  assert.deepEqual(config(), expected);
  assert.equal(guest(`cat '${marker}'`).trim(), "bridge upgrade keep me");
  console.log(
    `${oldPackage.version} → ${newPackage.version}: bridge config and data share preserved`,
  );
} finally {
  guest(`rm -f '${marker}'`);
}
