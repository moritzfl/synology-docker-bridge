import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// /proc/<pid>/cmdline is readable by every local user on DSM. A bearer token in curl's arguments
// would hand the whole control API to any of them, so the CGIs pass it on stdin instead.
const ui = fileURLToPath(new URL("../templates/ui/", import.meta.url));
const scripts = fs.readdirSync(ui).filter((name) => /\.(cgi|sh)$/.test(name));
const read = (name) => fs.readFileSync(path.join(ui, name), "utf8");

test("CGI checks numeric membership, complete privilege lookups and validated network masks", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cgi-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(dir, "group"),
    "administrators:x:101:\nDomain administrators Team:x:2101:\nusers:x:100:\n",
  );
  fs.writeFileSync(
    path.join(dir, "auth.sh"),
    read("auth.sh")
      .replaceAll("/etc/group", "./group")
      .replace("/usr/syno/synoman/webman/modules/authenticate.cgi", "authenticate")
      .replace("/usr/bin/sqlite3", "rules_db"),
  );
  const run = (command, env = {}) =>
    execFileSync(
      "sh",
      [
        "-c",
        `
    . ./auth.sh
    authenticate() { echo anna; }
    id() {
      if [ "$1" = -G ]; then echo "$GROUP_IDS"; return "$ID_STATUS"; fi
      echo 123
    }
    rules_db() {
      case "$*" in *"ID IN (100,2101)"*) ;; *) return 1 ;; esac
      printf '%s\\n' "$RULES"
      return "$DB_STATUS"
    }
    require_user
    ${command}
  `,
      ],
      {
        cwd: dir,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          GROUP_IDS: "100 2101",
          ID_STATUS: "0",
          DB_STATUS: "0",
          RULES: "0.0.0.0|",
          REMOTE_ADDR: "192.0.2.14",
          HTTP_X_SYNO_TOKEN: "test",
          ...env,
        },
      },
    ).trim();
  const admin = "if is_admin; then echo yes; else echo no; fi";
  const allowed = "if has_app_privilege; then echo yes; else echo no; fi";
  assert.equal(run(admin), "no");
  assert.equal(run(admin, { GROUP_IDS: "100 101" }), "yes");
  assert.deepEqual(JSON.parse(run("json_groups")), ["users", "Domain administrators Team"]);
  assert.match(run(allowed, { ID_STATUS: "1" }), /"denied"/);
  assert.match(run(allowed, { GROUP_IDS: "100 bad" }), /"denied"/);
  assert.equal(run(allowed, { DB_STATUS: "1" }), "no");
  assert.equal(run(allowed, { RULES: "0.0.0.0|\n|0.0.0.0" }), "no");
  for (const mask of ["24", "255.255.255.0"]) {
    assert.equal(run(allowed, { RULES: `192.0.2.0/${mask}|` }), "yes");
    assert.equal(run(allowed, { RULES: `0.0.0.0|\n|192.0.2.0/${mask}` }), "no");
  }
  assert.equal(run(allowed, { RULES: "0.0.0.0|192.0.2.0/255.0.255.0" }), "no");
  assert.equal(run(allowed, { RULES: "192.0.2.0/33|" }), "no");
});

test("CGIs never put the control token in a process argument", () => {
  assert.match(
    read("auth.sh"),
    /bridge_curl\(\)\s*\{[\s\S]*?--config -/,
    "the helper reads the header from stdin",
  );
  for (const file of scripts) {
    const text = read(file);
    assert.doesNotMatch(text, /-H\s+["']Authorization:/, `${file}: bearer in the curl arguments`);
    assert.doesNotMatch(text, /Bearer \$TOKEN/, `${file}: token interpolated into an argument`);
  }
});

test("admin CGIs check access before storing a request body, in private files", () => {
  for (const file of ["config.cgi", "settings.cgi"]) {
    const text = read(file);
    const auth = text.indexOf("require_admin");
    const body = text.indexOf("head -c");
    assert.ok(auth >= 0 && body > auth, `${file}: access is checked before the body is read`);
    assert.match(text, /umask 077/, `${file}: private files`);
    assert.match(text, /mktemp "\$VAR\//, `${file}: unpredictable temporary names`);
    assert.doesNotMatch(text, /\$\$\.(in|out|json)/, `${file}: no predictable process-id names`);
  }
});

test("every CGI reaches the bridge through the stdin helper", () => {
  for (const file of scripts) {
    const text = read(file);
    if (!text.includes("http://localhost/") && !text.includes("http://localhost$")) continue;
    assert.match(
      text,
      /bridge_curl "\$(TOKEN|token)"/,
      `${file}: token-bearing call without helper`,
    );
  }
  assert.match(
    read("settings.cgi"),
    /--data-binary "@\$input"/,
    "the body is a file, not an argument",
  );
});
