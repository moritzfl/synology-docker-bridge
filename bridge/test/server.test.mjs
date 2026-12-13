import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createOutput, moveExclusive } from "../src/output.mjs";
import { openFolder } from "../src/validate.mjs";
import { SESSION_COOKIE_BASE } from "../src/cookies.mjs";

const linux = {
  skip:
    process.platform !== "linux" || !fs.existsSync(new URL("../rename-exclusive", import.meta.url)),
};
const prefix = "/webman/3rdparty/demo/proxy";
const origin = "https://nas:5001";

async function listen(t, server, address = { host: "127.0.0.1", port: 0 }) {
  server.listen(address);
  await once(server, "listening");
  t.after(() => server.close());
  return server.address().port;
}

function request(address, route, headers = {}, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        ...address,
        path: route,
        headers,
        method: body === undefined ? "GET" : "POST",
        agent: false,
      },
      (res) => {
        let text = "";
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

async function fixture(t, { own = false, output = false, starting = false, backend } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "br-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const hostRoot = path.join(dir, "share");
  fs.mkdirSync(hostRoot);
  fs.writeFileSync(path.join(dir, "token"), "test-control", { mode: 0o600 });
  const dockerSocket = path.join(dir, "engine.sock");
  const engine = { fail: false, starts: 0, stops: 0, inspections: 0 };
  await listen(
    t,
    http.createServer((req, res) => {
      if (req.url.endsWith("/json")) {
        engine.inspections++;
        if (starting && engine.inspections === 1) {
          res.writeHead(404);
          return res.end();
        }
        return res.end(JSON.stringify({ Id: "test", State: { Status: "running" } }));
      }
      if (req.url.endsWith("/start")) {
        engine.starts++;
        if (engine.fail) {
          engine.fail = false;
          res.writeHead(500);
          return res.end("start failed");
        }
      } else if (req.url.includes("/stop?")) {
        engine.stops++;
        if (engine.onStop) return engine.onStop(res);
      }
      res.writeHead(204);
      res.end();
    }),
    dockerSocket,
  );
  const app = http.createServer((req, res) => {
    if (req.url === "/stream") {
      res.write("hello");
      return;
    }
    res.setHeader("Set-Cookie", ["id=bad; Path=/", "theme=blue; Path=/"]);
    res.end(JSON.stringify(req.headers));
  });
  app.on("upgrade", (req, socket) => {
    const result =
      req.url === "/reject"
        ? "400 Rejected"
        : "101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket";
    socket.write(
      `HTTP/1.1 ${result}\r\nSet-Cookie: id=bad; Path=/\r\nSet-Cookie: theme=blue; Path=/\r\nX-Scheme: ${req.headers["x-forwarded-proto"]}\r\nContent-Length: 0\r\n\r\n`,
    );
    socket.on("error", () => {});
    socket.on("end", () => socket.end());
    if (req.url === "/reject") socket.end();
  });
  const internal = await listen(t, backend || app);
  const reserve = net.createServer();
  const port = await listen(t, reserve);
  await new Promise((resolve) => reserve.close(resolve));
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL("../src/server.mjs", import.meta.url))],
    {
      env: {
        BRIDGE_TOKEN_FILE: path.join(dir, "token"),
        BRIDGE_ENV_FILE: path.join(dir, ".env"),
        BRIDGE_DOCKER_SOCKET: dockerSocket,
        BRIDGE_INTERNAL_PORT: String(internal),
        BRIDGE_CONTROL_PORT: String(port),
        BRIDGE_OWN_ORIGIN: String(own),
        BRIDGE_PROXY_PREFIX: own ? "" : prefix,
        BRIDGE_PUBLIC_PATHS: "/free",
        BRIDGE_SESSION_COOKIE: own ? `${SESSION_COOKIE_BASE}_demo` : SESSION_COOKIE_BASE,
        BRIDGE_DATA_DIR: dir,
        BRIDGE_IDENTITY_HEADERS: "true",
        BRIDGE_OUTPUT: String(output),
        BRIDGE_HOST_ROOT: hostRoot,
        BRIDGE_ALLOWED_ROOT: "/share",
        BRIDGE_OUTPUT_SUBDIR: "old",
        BRIDGE_OUTPUT_LINK: ".current",
      },
    },
  );
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await once(child, "exit");
    }
  });
  let logs = "";
  await new Promise((resolve, reject) => {
    child.stderr.on("data", (s) => (logs += s));
    child.stdout.on("data", (s) => {
      logs += s;
      if (logs.includes("serving through DSM nginx")) resolve();
    });
    child.once("exit", () => reject(new Error(logs)));
  });
  const control = (route, data) =>
    request(
      { socketPath: path.join(dir, "control.sock") },
      route,
      { authorization: "Bearer test-control" },
      data && JSON.stringify(data),
    );
  const address = { host: "127.0.0.1", port };
  const base = own ? "/__app" : "/__proxy";
  const headers = {
    host: own ? "nas:4387" : "nas:5001",
    origin,
    "x-forwarded-proto": "https",
    "x-real-ip": "192.0.2.1",
    "x-forwarded-prefix": "/bogus",
    "x-forwarded-host": "bad",
    "x-forwarded-for": "bad",
    forwarded: "bad",
  };
  const web = (route, extra, body) => request(address, route, { ...headers, ...extra }, body);
  async function upgrade(route, cookie) {
    const socket = net.connect(address);
    t.after(() => socket.destroy());
    let text = "";
    const response = new Promise((resolve, reject) => {
      socket.on("data", (s) => {
        text += s;
        if (text.includes("\r\n\r\n")) resolve(text);
      });
      socket.on("close", () => resolve(text));
      socket.on("error", reject);
    });
    socket.write(
      `GET ${route} HTTP/1.1\r\nHost: ${headers.host}\r\nOrigin: https://${headers.host}\r\nCookie: ${cookie}\r\nX-Forwarded-Proto: https\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`,
    );
    return { socket, text: await response };
  }
  return {
    dir,
    web,
    control,
    upgrade,
    base,
    address,
    headers,
    hostRoot,
    engine,
    pid: child.pid,
    logs: () => logs,
  };
}

test(
  "the Linux worker drops root, supplementary groups and capabilities",
  {
    skip: process.platform !== "linux" || process.getuid() !== 0,
  },
  async (t) => {
    const { pid } = await fixture(t);
    const workers = fs
      .readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8")
      .trim()
      .split(/\s+/);
    assert.equal(workers.length, 1);
    const status = fs.readFileSync(`/proc/${workers[0]}/status`, "utf8");
    for (const field of ["Uid", "Gid"])
      assert.match(status, new RegExp(`^${field}:[ \\t]+65534([ \\t]+65534){3}$`, "m"));
    assert.match(status, /^Groups:[ \t]*$/m);
    assert.match(status, /^CapEff:\s+0+$/m);
  },
);

test("first logins share one identity secret when the app appears after the bridge", async (t) => {
  const { control, engine, dir } = await fixture(t, { starting: true });
  const secret = path.join(dir, ".bridge-secret");
  assert.equal(fs.existsSync(secret), false);
  const grants = await Promise.all(
    ["anna", "bob"].map((user) => control("/session", { user, origin })),
  );
  assert.deepEqual(
    grants.map((grant) => grant.status),
    [200, 200],
  );
  assert.notEqual(grants[0].text, grants[1].text);
  assert.equal(engine.inspections, 2);
  assert.equal(fs.statSync(secret).mode & 0o777, 0o400);
});

for (const own of [false, true])
  test(
    `isolated listeners, grant, HTTP, WebSocket and revocation (webPorts: ${own})`,
    { timeout: 15000 },
    async (t) => {
      const { web, control, upgrade, base, address, headers, dir } = await fixture(t, { own });
      assert.equal(fs.statSync(path.join(dir, "control.sock")).mode & 0o777, 0o600);
      assert.equal(
        (await request({ socketPath: path.join(dir, "control.sock") }, "/status")).status,
        401,
      );
      assert.equal((await web("/status", { authorization: "Bearer test-control" })).status, 404);
      const other = own ? "/__proxy" : "/__app";
      assert.equal((await web(other + "/free")).status, 404);
      assert.equal((await upgrade(other + "/free", "")).text, "");
      assert.equal((await web("/__public/free")).status, own ? 404 : 200);
      assert.equal((await web(base + "/free")).status, own ? 200 : 401);
      if (own) assert.match((await upgrade(base + "/free", "")).text, /101 Switching/);
      const name = own ? `${SESSION_COOKIE_BASE}_demo` : SESSION_COOKIE_BASE;
      const mint = async (groups = [], user = "anna") => {
        const grant = await control("/session", { user, origin, groups });
        assert.match(grant.text, /^[\da-f]{64}$/);
        const selector = grant.text.slice(0, 16);
        return { selector, proof: `${name}_grant_${selector}=${grant.text.slice(16)}` };
      };
      const login = base + "/__bridge_login";
      const { selector, proof } = await mint(["editors"]);
      assert.equal((await web(login + "?token=bogus")).status, 403);
      assert.equal((await web(login, {}, selector)).status, 401);
      assert.equal(
        (await web(login, { cookie: proof, origin: "https://nas:5002" }, selector)).status,
        401,
      );
      const opened = await web(login, { cookie: proof }, selector);
      assert.equal(opened.status, 204);
      assert.equal(opened.headers["access-control-allow-origin"], origin);
      assert.equal((await web(login, { cookie: proof }, selector)).status, 401);
      const cookie = opened.headers["set-cookie"].at(-1).split(";")[0];
      const response = await web(base + "/echo", {
        cookie: `${cookie}; ${proof}; id=private; theme=blue`,
        "remote-user": "other",
      });
      const scoped = `theme=blue; Path=${own ? "" : prefix}/`;
      assert.deepEqual(response.headers["set-cookie"], [scoped]);
      const echo = JSON.parse(response.text);
      assert.equal(echo["remote-user"], "anna");
      assert.equal(echo["remote-groups"], "editors");
      assert.equal(
        echo["x-bridge-secret"],
        fs.readFileSync(path.join(dir, ".bridge-secret"), "utf8").trim(),
      );
      assert.equal(echo.cookie, "theme=blue");
      assert.equal(echo["x-forwarded-proto"], "https");
      assert.equal(echo["x-forwarded-host"], headers.host);
      assert.equal(echo["x-forwarded-port"], own ? "4387" : "5001");
      assert.equal(echo["x-forwarded-for"], "192.0.2.1");
      assert.equal(echo["x-forwarded-prefix"], own ? undefined : prefix);
      assert.equal(echo.forwarded, undefined);
      const plain = await web(base + "/echo", { cookie, host: "nas", "x-forwarded-proto": "http" });
      assert.equal(JSON.parse(plain.text)["x-forwarded-port"], "80");
      const again = await mint(["editors"]);
      const tab = await web(login, { cookie: `${cookie}; ${again.proof}` }, again.selector);
      assert.equal(tab.headers["set-cookie"].at(-1).split(";")[0], cookie);
      const accepted = await upgrade(base + "/ws", cookie);
      const rejected = await upgrade(base + "/reject", cookie);
      assert.match(accepted.text, /101 Switching/);
      assert.match(rejected.text, /400 Rejected/);
      for (const { text } of [accepted, rejected]) {
        assert.ok(text.includes(scoped), text);
        assert.doesNotMatch(text, /id=bad/);
        assert.match(text, /x-scheme: https\r\n/i);
      }
      const closed = once(accepted.socket, "close");
      const stream = http.get({
        ...address,
        path: base + "/stream",
        headers: { ...headers, cookie },
      });
      const [res] = await once(stream, "response");
      res.resume();
      const ended = new Promise((resolve) => res.once("close", resolve));
      const refresh = await mint();
      assert.equal(
        (
          await web(
            base + "/__bridge_refresh",
            { cookie: `${cookie}; ${refresh.proof}` },
            refresh.selector,
          )
        ).status,
        204,
      );
      await Promise.all([closed, ended]);
      const switched = await mint([], "bob");
      assert.equal(
        (
          await web(
            base + "/__bridge_refresh",
            { cookie: `${cookie}; ${switched.proof}` },
            switched.selector,
          )
        ).status,
        401,
      );
      assert.equal((await web(base + "/echo", { cookie })).status, 401);
      async function signIn() {
        const grant = await mint();
        const opened = await web(login, { cookie: grant.proof }, grant.selector);
        return opened.headers["set-cookie"].at(-1).split(";")[0];
      }
      const first = await signIn();
      const second = await signIn();
      assert.equal((await web(base + "/__bridge_logout", { cookie: first }, "")).status, 204);
      assert.equal((await web(base + "/echo", { cookie: first })).status, 401);
      assert.equal((await web(base + "/echo", { cookie: second })).status, 200);
      assert.equal((await control("/revoke", { user: "anna" })).status, 200);
      assert.equal((await web(base + "/echo", { cookie: second })).status, 401);
    },
  );

test(
  "the proxy streams a chunked upload and reply without waiting for either to finish",
  { timeout: 15000 },
  async (t) => {
    const backend = http.createServer((req, res) => {
      assert.equal(req.method, "POST");
      assert.equal(req.url, "/free?q=a%2Bb");
      assert.equal(req.headers.host, "nas:4387");
      assert.equal(req.headers["x-hop"], undefined);
      res.writeHead(200, {
        Connection: "x-private",
        "X-Private": "hop",
        "Content-Type": "application/octet-stream",
      });
      req.pipe(res);
    });
    const { address, headers } = await fixture(t, { own: true, backend });
    const req = http.request({
      ...address,
      method: "POST",
      path: "/__app/free?q=a%2Bb",
      headers: { ...headers, connection: "X-Hop", "x-hop": "client" },
    });
    t.after(() => req.destroy());
    const first = Buffer.from([0, 0xff, 0x80, 1]);
    const rest = Buffer.alloc(256 * 1024, 0xc3);
    req.write(first);
    const [res] = await once(req, "response");
    assert.equal(res.headers["x-private"], undefined);
    const received = [];
    for await (const chunk of res) {
      if (!received.length) req.end(rest);
      received.push(chunk);
    }
    assert.deepEqual(Buffer.concat(received), Buffer.concat([first, rest]));
  },
);

test(
  "WebSocket relay preserves early bytes, binary traffic and rejected response bodies",
  { timeout: 15000 },
  async (t) => {
    const backend = http.createServer();
    backend.on("upgrade", (req, socket, head) => {
      socket.on("error", () => {});
      if (req.url.endsWith("?reject")) {
        socket.end(
          "HTTP/1.1 403 Forbidden\r\nTransfer-Encoding: chunked\r\n\r\n4\r\nnope\r\n0\r\n\r\n",
        );
        return;
      }
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Protocol: demo\r\n\r\n\x82\x01\xff",
        "latin1",
      );
      socket.write(head);
      socket.pipe(socket);
    });
    const { address } = await fixture(t, { own: true, backend });
    const client = net.connect(address);
    t.after(() => client.destroy());
    const start = (suffix) =>
      `GET /__app/free${suffix} HTTP/1.1\r\nHost: nas:4387\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`;
    const frame = "\x82\x81\x00\x01\x02\x03\xfe";
    client.write(start("") + frame, "latin1");
    let text = "";
    for await (const chunk of client) {
      text += chunk.toString("latin1");
      if (text.endsWith(frame + frame)) break;
      if (text.endsWith(frame)) client.write(frame, "latin1");
    }
    assert.match(text, /sec-websocket-protocol: demo\r\n/i);
    assert.equal(text.split("\r\n\r\n")[1], "\x82\x01\xff" + frame + frame);
    const rejected = net.connect(address);
    t.after(() => rejected.destroy());
    rejected.write(start("?reject"));
    let reply = "";
    for await (const chunk of rejected) reply += chunk;
    assert.match(reply, /^HTTP\/1.1 403 Forbidden/);
    assert.doesNotMatch(reply, /transfer-encoding/i);
    assert.ok(reply.endsWith("\r\n\r\nnope"));
  },
);

test(
  "a broken app response returns a localized 502 and the next request still works",
  { timeout: 15000 },
  async (t) => {
    const backend = http.createServer((req, res) => {
      if (req.url.endsWith("?reset")) return req.socket.destroy();
      if (req.url.endsWith("?invalid")) return req.socket.end("HTTP/1.1 000 Error\r\n\r\n");
      res.writeHead(302, { Location: "/next" });
      res.end();
    });
    const { web } = await fixture(t, { backend });
    for (const reason of ["reset", "invalid"]) {
      const result = await web(`/__public/free?${reason}`, { "accept-language": "de" });
      assert.equal(result.status, 502);
      assert.match(result.text, /antwortet noch nicht/);
    }
    const redirect = await web("/__public/free");
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.location, "/webman/3rdparty/demo/public/next");
  },
);

test("a folder change reserves the package until the app has restarted", linux, async (t) => {
  const { control, engine } = await fixture(t, { output: true });
  const stopped = new Promise((resolve) => {
    engine.onStop = resolve;
  });
  const changing = control("/apply", { outputDir: "/share/next", moveExisting: false });
  const response = await stopped;
  try {
    assert.equal((await control("/apply", { restart: true })).status, 409);
    assert.equal((await control("/output", { path: "/share/other" })).status, 409);
  } finally {
    engine.onStop = null;
    response.writeHead(204);
    response.end();
  }
  assert.equal((await changing).status, 200);
  assert.equal(engine.stops, 1);
  assert.equal(engine.starts, 1);
});

test(
  "apply reports duplicates and restores the active directory on a start failure",
  linux,
  async (t) => {
    const { control, hostRoot, engine, dir, logs } = await fixture(t, { output: true });
    const file = (name) => path.join(hostRoot, name);
    fs.mkdirSync(file("next"));
    fs.mkdirSync(file("old/sub"));
    fs.writeFileSync(file("old/a"), "a");
    fs.writeFileSync(file("old/b"), "b");
    fs.writeFileSync(file("next/b"), "other");
    const apply = () => control("/apply", { outputDir: "/share/next" });
    engine.fail = true;
    assert.equal((await apply()).status, 500, logs());
    assert.deepEqual(fs.readdirSync(file("old")).sort(), ["a", "b", "sub"]);
    assert.equal(fs.readlinkSync(file(".current")), "old");
    assert.match(fs.readFileSync(path.join(dir, ".env"), "utf8"), /\/share\/old/);
    const result = await apply();
    assert.equal(result.status, 200, result.text);
    const data = JSON.parse(result.text);
    assert.deepEqual(data.moved.sort(), ["a", "sub"]);
    assert.deepEqual(data.skipped, ["b"]);
    assert.equal(fs.readFileSync(file("old/b"), "utf8"), "b");
    assert.equal(fs.readFileSync(file("next/b"), "utf8"), "other");
    assert.equal(fs.readlinkSync(file(".current")), "next");
  },
);

test(
  "a pinned destination resists swaps and a late duplicate is never replaced",
  linux,
  async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "folder-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const from = await openFolder(dir, "from", true);
    const to = await openFolder(dir, "to", true);
    t.after(() => Promise.all([from.close(), to.close()]));
    fs.writeFileSync(path.join(dir, "from/a"), "source");
    fs.renameSync(path.join(dir, "to"), path.join(dir, "old"));
    fs.symlinkSync(os.tmpdir(), path.join(dir, "to"));
    await assert.rejects(to.verify(), /outside/);
    fs.writeFileSync(path.join(dir, "old/a"), "late");
    await assert.rejects(moveExclusive(from, to, "a"), { code: "EEXIST" });
    assert.equal(fs.readFileSync(path.join(dir, "old/a"), "utf8"), "late");
    assert.equal(fs.readFileSync(path.join(dir, "from/a"), "utf8"), "source");
  },
);

test(
  "output recovery reverses an interrupted move without replacing a later edit",
  linux,
  async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "recovery-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const config = {
      hostRoot: dir,
      allowedRoot: "/share",
      container: "test",
      outputLink: ".current",
    };
    const journal = path.join(dir, "job.json");
    const starts = [];
    let containerId = "original";
    let stopped = 0;
    const docker = {
      inspect: async () => ({ id: containerId, state: "running" }),
      stop: async (id) => {
        assert.equal(id, "original");
        stopped++;
      },
      start: async (id) => {
        assert.equal(id, "original");
        starts.push("started");
      },
    };
    const manager = () =>
      createOutput({ config, journal, docker, save: (value) => starts.push(value), log: () => {} });
    fs.mkdirSync(path.join(dir, "old"));
    fs.symlinkSync("old", path.join(dir, ".current"));
    fs.writeFileSync(path.join(dir, "old/a"), "original");
    const start = docker.start;
    docker.start = async () => {
      containerId = "replacement";
      throw new Error("interrupted");
    };
    await assert.rejects(manager().change("/share/old", "/share/new", true), /container changed/);
    docker.start = start;
    assert.deepEqual(starts.splice(0), ["/share/new"]);
    await assert.rejects(manager().resume("/share/new"), /container changed/);
    containerId = "original";
    fs.renameSync(path.join(dir, "old"), path.join(dir, "renamed"));
    fs.mkdirSync(path.join(dir, "old"));
    await assert.rejects(manager().resume("/share/new"), /directories changed/);
    assert.equal(stopped, 1, "no recovery actions against a different container or folder");
    fs.rmdirSync(path.join(dir, "old"));
    fs.renameSync(path.join(dir, "renamed"), path.join(dir, "old"));
    fs.writeFileSync(path.join(dir, "old/a"), "later");
    await assert.rejects(manager().resume("/share/new"), { code: "EEXIST" });
    assert.equal(fs.readFileSync(path.join(dir, "old/a"), "utf8"), "later");
    assert.deepEqual(starts, []);
    assert.ok(manager().pending());
    fs.renameSync(path.join(dir, "old/a"), path.join(dir, "old/later"));
    await manager().resume("/share/new");
    assert.deepEqual(starts, ["/share/old", "started"]);
    assert.equal(fs.readFileSync(path.join(dir, "old/a"), "utf8"), "original");
    assert.equal(fs.readlinkSync(path.join(dir, ".current")), "old");
    assert.equal(manager().pending(), false);
  },
);
