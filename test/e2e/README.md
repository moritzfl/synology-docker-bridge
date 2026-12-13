# Virtual DSM tests

Installs real SPKs in a real DSM 7.2.2 guest ([vdsm/virtual-dsm](https://github.com/vdsm/virtual-dsm))
and drives their windows in a browser. Use a disposable guest. The default configuration maps
only DSM's own ports (`15001` → 5000, `15002` → 5001). The scripts read the package name,
DSM app class and any dedicated listeners from the SPK.

## Once

```sh
cd test/e2e
docker compose pull         # pinned multi-architecture launcher from GHCR
docker compose up -d        # first boot under software emulation is slow
npm ci
npx playwright install chromium webkit
node setup.mjs              # creates the DSM administrator and .auth/
```

The nginx demo fits in the default 2 GB guest. For large packages, start the guest with
`DSM_RAM_SIZE=6G docker compose up -d`. Container Manager can use several times the size
of the compressed SPK while loading the embedded images. Keep the same setting when
recreating the guest.

Then, in the guest's DSM: install and start **Container Manager** from Package Center, and turn
on SSH in **Control Panel → Terminal & SNMP** (the scripts run guest commands over SSH through
`docker exec … nc`, never through a published port).

The scripts require one running Virtual DSM container or an explicit `E2E_DSM_CONTAINER`.
The round pins that container ID for all steps. If you select another guest, set `DSM_HTTP`
and `DSM_HTTPS` to its matching browser addresses.

## A round

```sh
node ../../packaging/generate.mjs --config ../../examples/nginx/app.json
node round.mjs ../../packaging/dist/dsm-nginx-demo-<version>-x86_64.spk [<other>.spk]
```

Give the demo first: its `/whoami` page lets the rights test check the identity headers. The
round also checks that anonymous requests to `/bridge-health` return `200` and `demo ready`.
A second package adds the side-by-side session check.

For a dedicated-port round, add `"webPorts": { "http": 4386, "https": 4387 }` to a copy of
the demo config alongside `app.json`. Start the guest with
`docker compose -f compose.yaml -f compose.ports.yaml up -d`, build that config and run the
same round. The extra mappings preserve the ports in the browser. The public check also tests
that neither DSM path serves the endpoint.

| Script                                           | Checks                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `install.mjs <spk>...`                           | Uploads to the volume (not the guest's small `/tmp`), verifies the checksum, `synopkg install`, waits for both containers                                                                                                                                                                                                                                      |
| `window.mjs <id> <class>`                        | As administrator: no help button, the one admin control, the app in a new tab (title bar, reload, bookmark, after signing in), the folder hint and rejection, moving the folder there and back, the phone dialog (turns the Login Portal address on), a hung app's Restart, silent re-login after the bridge restarts, Start for a stopped app, no page errors |
| `access.mjs <id> <class>`                        | For apps running as the package user: Folder access lists the app's folders as that user sees them and opens by itself when one is closed; each opens DSM's own permission dialog on the package user; granting Read/Write there and saving turns the row to Read and write and lets the app write. Adds and removes only its own permission entry             |
| `public.mjs <id> <path> [expected [http https]]` | Checks the anonymous response and rejection of other paths, including dot segments and encoded separators. With dedicated ports, also checks that DSM's own ports do not serve the endpoint.                                                                                                                                                                   |
| `rights.mjs <id> <class> [<id2> <class2>]`       | Per-package cookies side by side; a non-admin user without the privilege is refused, also by URL; a user grant and a group grant each open the app, and `Remote-User` names the user while forged headers are dropped; revoked, the next open is refused and the open session ends on its re-check; German for a German browser                                |
| `portal.mjs <id>`                                | The Login Portal address on desktop Chrome and an iPhone: the app on its own, the window as wide as the device, the app's Home Screen icon, Sign Out in the account menu, "Open in new tab" in DSM's header to a tab without it, which can go on the Home Screen and gets a token through DSM when started from there                                          |
| `layout.mjs [--portal]`                          | With the nginx demo installed: drag-resize, nested scrolling, maximize/restore, and reopen on Chromium and WebKit. With the demo's Login Portal address enabled, also test WebKit phone orientation and scrolling.                                                                                                                                             |
| `upgrade.mjs <old-demo.spk> <new-demo.spk>`      | On a disposable guest: installs two versions of the nginx demo in order, verifies both containers run at the new version, and checks that the bridge configuration and a file in the data share survive.                                                                                                                                                       |

Screenshots go to `output/`. `GUEST_TIMEOUT_MS` raises the guest command timeout for slow
installs under emulation.

## Notes

- Guest commands need a full `PATH` for Synology tools; `lib.mjs` sets it.
- The first start after installing loads the embedded images; under emulation (`KVM=N` on Apple
  Silicon) that takes a few minutes.
- If Package Center reports `Import failed: .../image.tar` for a large image under emulation,
  run `E2E_PRELOAD_IMAGES=1 node install.mjs <file.spk>`. This streams the images from the
  checksum-verified upload into the guest's Docker engine before installing the same SPK.
  Record this as a warm-cache install. Leave the option unset to test a cold import.
- The rights test creates a unique non-admin user and group per run and removes them and
  their privilege rules in cleanup. The access test skips existing package ACLs and checks
  that removing its grant restores the original rules.

Virtual DSM tests are manual. Use a deployment covered by your [Synology Virtual DSM license](https://www.synology.com/en-us/products/VDSM_License_Pack). GitHub Actions does not download or boot DSM.
