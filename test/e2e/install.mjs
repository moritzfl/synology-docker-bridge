// Installs or upgrades SPKs in the guest the way Package Center does, and waits for the package's
// containers. Usage: node install.mjs <file.spk>...
import { guest, logger, packageInfo, upload } from "./lib.mjs";
import { randomUUID } from "node:crypto";

const log = logger();
for (const spk of process.argv.slice(2)) {
  const info = packageInfo(spk);
  const remote = `/volume1/@tmp/e2e-${info.id}-${randomUUID()}.spk`;
  log(`${info.id} ${info.version}: uploading`);
  let result;
  try {
    upload(spk, remote);
    if (process.env.E2E_PRELOAD_IMAGES === "1") {
      // Under software emulation the DSM worker can fail on a cold import of large images.
      // Warm Docker's layer cache from the verified upload, then install the original SPK.
      log(`${info.id}: preloading embedded images`);
      guest(
        `set -o pipefail; tar -xOf '${remote}' package.tgz | tar -xzOf - image.tar | docker load`,
        1_800_000,
      );
    }
    result = guest(`synopkg install '${remote}' 2>&1`, 1_800_000).trim();
  } finally {
    guest(`rm -f '${remote}'`);
  }
  if (!/"success"\s*:\s*true\b/.test(result))
    throw new Error(`${info.id}: install failed: ${result}`);
  guest(`synopkg start ${info.id} >/dev/null 2>&1; true`, 600_000);
  let healthy = false;
  for (let i = 0; i < 60; i++) {
    const running = guest(
      `docker ps --format '{{.Names}}' | grep -cx -e '${info.id}' -e '${info.id}-bridge' || true`,
    ).trim();
    if (running === "2") {
      healthy = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  const installed = guest(`grep ^version= /var/packages/${info.id}/INFO`).trim();
  if (installed !== `version="${info.version}"` || !healthy) {
    const containers = guest(`docker ps -a --format '{{.Names}} {{.Status}}'`, 30_000);
    throw new Error(
      `${info.id}: expected version ${info.version} and two running containers; got ${installed}\n${containers}`,
    );
  }
  log(`${info.id}: installed ${installed}, app and bridge running`);
}
