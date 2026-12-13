# Changelog

All notable changes to synology-docker-bridge are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
Versions up to 0.2.0 were not released on their own; AirPlay Capture 2.0.0 ships 0.2.0
(`d636fe8`), and the first section below lists the changes since then.

## [Unreleased]

## [0.5.0] - 2026-12-13

### Migration

- Rebuild the whole SPK and upgrade it through Package Center. The bridge image, nginx
  routes, CGIs and window now use a new login and control protocol. Reopen any app windows
  left open during the upgrade.
- For apps with `webPorts`, point bookmarks and public links at the dedicated HTTP or HTTPS
  port. DSM's `/proxy/` and `/public/` paths no longer serve these apps.
- Run `node packaging/generate.mjs --config app.json --check` before building. Use JSON
  booleans and numeric ports, choose distinct host ports and avoid overlapping mounts.
  In `appEnv`, only the four documented bridge variables expand. Literal defaults such as
  `${APP_PUBLIC_URL:-/local}` are supported.
- If an app normally returns an HTTP error until the user signs in, set `configFile.ready`
  to a command that checks when it is ready after a settings change.

### Changed

- HTTP and WebSocket forwarding now uses Node's built-in streams. The bridge no longer
  depends on `http-proxy` or any other npm runtime package.

### Security

- DSM authorization checks numeric group membership, preserves multi-word group names and
  denies access on failed privilege lookups or unreadable deny rules.
- The web proxy runs without root privileges. Package CGIs use a private Unix socket for
  Docker and settings operations.
- Login and refresh use browser-bound POST grants. The wrapper requests logout when it detects
  DSM sign-out. Revocation and identity changes close protected HTTP streams and WebSockets.
- WebSocket handshakes now receive the same cookie protections as HTTP responses. The proxy
  replaces untrusted forwarding headers with the external address and protocol from DSM nginx.
- Bridge builds refresh Alpine security updates, including Node.js 22, OpenSSL and BusyBox.

### Fixed

- Settings saves detect concurrent edits, require configured checks and verify the actual
  restart. Interrupted saves retain recovery data until the new or previous settings work.
  Settings readable through DSM share permissions stay readable by the app after a save or
  rollback. The default readiness check now requires an HTTP 2xx or 3xx response.
- Output folder changes use no-replace moves within one share, report skipped names and undo
  partial moves after a failure or interruption. Saved paths preserve quotes and backslashes.
- Reloading an embedded DSM window requests fresh credentials from its parent.
- Upgrades use the new app's container port while preserving saved settings and output paths.
- Update checks recognize Docker Hub aliases and follow relative registry pagination links.

## [0.4.2] - 2026-11-24

### Fixed

- Settings saves repair private root-owned files for non-root app containers. Packages whose
  apps start as root and drop privileges can set `configFile.owner` to the settings reader's
  numeric `UID:GID` without making settings world-readable.
- SPKs convert Docker exports with OCI metadata to classic Docker archives for compatibility
  with DSM Container Manager. Only the requested app and bridge tags are embedded; bare names
  select `:latest` only. Give digest-pinned images and image IDs a local tag before building so
  DSM can start the images offline.

## [0.4.1] - 2026-11-19

### Fixed

- Upgrades select a new automatically assigned private Docker port when replacing a mapped
  container. DSM can still reserve its old port after stopping it, causing an otherwise valid
  package upgrade to fail and require repair. Public app ports stay the same.
- Apps on ports of their own (`webPorts`) open again when DSM is reached on another port than
  5000/5001, such as 443 or a Login Portal port: the app lets exactly the DSM address it was
  opened from frame it, on the same host. In 0.4.0 the window stayed grey there.
- When the window cannot reach such an app's address, it says that the browser most likely does
  not trust the NAS certificate there yet (accepting it for DSM's port does not cover the app's
  port), and **Open address** opens it in a tab to accept it. The app then opens in the window by
  itself. Before, the message only pointed to the firewall.
- Buttons in the DSM desktop app toolbar are vertically centered.

## [0.4.0] - 2026-11-19

### Added

- **Open in new tab** on the Login Portal page too, left of the account name in DSM's header, so
  phones can show the app without that header. Added to the Home Screen, the tab opens like an
  app, with the app's name and icon.

### Migration

- Packages with output enabled now default to `<id>-output`. To keep an existing installation’s
  implicit `music` share, set `outputShare: "music"` before rebuilding. Explicit output shares
  and legacy output paths keep their names.
- Package validation checks the generated UI scripts and requires the Docker Compose CLI to
  validate the service model. A `dataDir` outside the package share needs `allowHostPaths: true`;
  `authMode: "none"` needs `appAuthenticatesRequests: true`.

### Security

- DSM and bridge session cookies are protected on authenticated and public routes, even when an
  app config names one in `publicCookies`. Authenticated writes, WebSocket upgrades and framing
  are origin-restricted. Host paths and package update links are visible only to administrators.
- Installation selects private loopback ports unless explicitly configured. Named image users
  can read their identity secret. Package state and environment files are written privately.
- Registry update checks constrain token and pagination requests to trusted origins and require
  HTTPS package links.

- The bridge no longer follows symlinks that an app places in its data folder: the shared identity
  secret and the settings file are opened without following links and written under fresh random
  names, so the root bridge cannot be pointed at another file.
- The control token no longer appears in the arguments of the CGIs' `curl` calls, where any local
  user could read it from `/proc`; it is passed on stdin.
- Revoking a user's access also closes that user's open WebSockets and discards one-time tokens
  that were not redeemed yet, so a removed privilege takes effect at once.
- Settings and config requests are authenticated before the body is read, and their bodies and
  answers are kept in private files with unpredictable names.
- DSM session tokens travel in the wrapper URL fragment and CGI request headers, keeping them out
  of access logs and the app's `Referer` header.
- A malformed absolute request target no longer ends the bridge process; it answers `400`.
- Changing the output folder no longer follows symlinks inside the share: missing folders are
  created one component at a time, and both folders are checked after stopping the app,
  so the root bridge cannot be led outside the share.

### Fixed

- The bridge's own pages (the app is starting, sign-in required) declare their language, so
  screen readers read the German pages in German.

## [0.3.0] - 2026-11-18

### Added

- **Settings** (`configFile`): administrators edit a settings file in the app's data folder under
  **Manage → Settings…**. Saving runs the app's own check first (`check`), restarts the app and
  waits until it is up (`ready`, `timeout`). If the app does not stay up, the previous file comes
  back and the editor reopens with the app's log. A restart of the bridge or the NAS in between
  does not leave a broken file behind.
- **Open in new tab**: a button in the window's title bar opens the app full page in a browser tab,
  for every user. The tab stays signed in like the window, survives a reload, and its address can
  be bookmarked.
- **Update hint** (`updates`): once a day the bridge looks for newer tags of the published image,
  on any registry. Administrators see an **Update available** button that links to the new
  package and can skip a version.
- **Ports of their own** (`webPorts`): apps that only work at the root of an address get two ports,
  served by DSM's web server with DSM's certificate. Their `publicPaths` are served there too, at
  the root and including WebSockets, and `publicCookies` names the app's cookies that visitors
  without a session keep, such as a CSRF cookie.
- **Unmodified images**: `files` mounts files the package brings into the app's container,
  read-only, and `command` replaces the image's start command.
- **Identity**: with `identityHeaders`, the app also receives `Remote-Name` (the DSM full name, in
  UTF-8) and `Remote-Email` (the address of a local DSM user).

### Changed

- A `publicPaths` entry with a trailing slash also allows the path itself.
- Non-square SVG icons are centered instead of stretched.

### Fixed

- A browser that reset a WebSocket while the app was still starting no longer stops the bridge.

[Unreleased]: https://github.com/moritzfl/synology-docker-bridge/compare/0.5.0...HEAD
[0.5.0]: https://github.com/moritzfl/synology-docker-bridge/compare/0.4.2...0.5.0
[0.4.2]: https://github.com/moritzfl/synology-docker-bridge/compare/0.4.1...0.4.2
[0.4.1]: https://github.com/moritzfl/synology-docker-bridge/compare/0.4.0...0.4.1
[0.4.0]: https://github.com/moritzfl/synology-docker-bridge/compare/0.3.0...0.4.0
[0.3.0]: https://github.com/moritzfl/synology-docker-bridge/compare/d636fe8...0.3.0
