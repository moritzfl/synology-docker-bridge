import http from "node:http";
import httpProxy from "http-proxy";
import { createAuthenticator } from "./auth.mjs";
import { dropDsmCookies, publicCookieHeader, scopeCookies, withoutDsmCookies } from "./cookies.mjs";
import { publicTarget } from "./public.mjs";
import { requestUrl } from "./request-url.mjs";
import { dsmAddress } from "./address.mjs";
import { applyIdentity } from "./identity.mjs";
import { log, sendJson, listenWithRetry } from "./http.mjs";
import { applyFraming, frameAncestors, framingOrigin } from "./framing.mjs";
import { crossSite, sameOrigin, unsafeMethod } from "./origin.mjs";

// Start with an empty environment. Drop supplementary groups as well as root before listening.
if (process.getuid() === 0) {
  process.setgroups([]);
  process.setgid(65534);
  process.setuid(65534);
}
process.on("disconnect", () => process.exit(0));
const config = await new Promise((resolve) => process.once("message", resolve));
let identitySecret = "";
const auth = createAuthenticator(config);
// A WebSocket that no HTTP request follows still has to end when its session does.
setInterval(() => auth.sweep(), 60_000).unref();

const proxy = httpProxy.createProxyServer({
  target: `http://127.0.0.1:${config.internalPort}`,
  ws: true,
});

function stripFrameHeaders(headers, prefix = "", request = null) {
  if (prefix && headers.location && String(headers.location).startsWith("/")) {
    const location = String(headers.location);
    if (!location.startsWith(`${prefix}/`)) {
      headers.location = `${prefix}${location}`;
    }
  }
  applyFraming(headers, frameAncestors(config, request?.headers.host, request?._bridgeFrame));
}

function responsePolicy(proxyResponse, request) {
  stripFrameHeaders(proxyResponse.headers, request._bridgePrefix || "", request);
  scopeCookies(proxyResponse.headers, request._bridgePrefix || "");
  const dropped = dropDsmCookies(proxyResponse.headers, config.sessionCookieBase);
  if (dropped.length) log("warn", "app cookies named like DSM's were dropped", { dropped });
}
proxy.on("proxyRes", (upstream, request, response) => {
  responsePolicy(upstream, request);
  if (response.destroyed) upstream.destroy();
  else response.once("close", () => upstream.destroy());
});
proxy.on("proxyReq", (outgoing, request, response) => {
  if (response.destroyed) outgoing.destroy();
  else response.once("close", () => outgoing.destroy());
});
// http-proxy writes both 101 and rejected upgrades directly, bypassing proxyRes.
// proxyReqWs runs before its response and upgrade listeners are registered.
proxy.on("proxyReqWs", (outgoing, request, client) => {
  outgoing.once("response", (response) => responsePolicy(response, request));
  outgoing.once("upgrade", (response, upstream) => {
    responsePolicy(response, request);
    if (client.destroyed) upstream.destroy();
    else client.once("close", () => upstream.destroy());
  });
  client.once("close", () => outgoing.destroy());
});

/**
 * A visitor without a session on one of the app's public paths: no identity headers, and of the
 * cookies only those the app lists. In particular not the app's own login cookie, which could
 * otherwise outlast a revoked DSM privilege.
 */
function makeAnonymous(request) {
  applyIdentity(request.headers, null, false);
  const cookie = publicCookieHeader(
    request.headers.cookie,
    config.publicCookies,
    config.sessionCookieBase,
  );
  if (cookie) {
    request.headers.cookie = cookie;
  } else {
    delete request.headers.cookie;
  }
}

/** On the app's own ports, a public path the app may serve without a session; else null. */
function ownPublicTarget(request) {
  return config.ownOrigin ? publicTarget(request.url, config.publicPaths) : null;
}

/** The request's cookies the app may see: none of the bridge's, and none of DSM's. */
function appCookies(header) {
  return withoutDsmCookies(auth.stripCookies(header));
}

// The bridge's own pages, in the browser's language. Inside the DSM window the wrapper shows the
// real state instead, in the user's DSM language.
const PAGE_TEXTS = {
  en: {
    starting: "Starting {app}",
    notAnswering: "The app is not answering yet. This page reloads by itself.",
    signInTitle: "Sign in required",
    signIn: "Sign in to open {app}",
    signInBody:
      "Open {app} from the DSM desktop. Its icon signs this window in with your DSM account.",
    openDsm: "Open DSM",
    reachableTitle: "{app} is reachable",
    reachable: "{app} now opens in DSM. You can close this tab.",
  },
  de: {
    starting: "{app} wird gestartet",
    notAnswering: "Die App antwortet noch nicht. Diese Seite lädt sich selbst neu.",
    signInTitle: "Anmeldung erforderlich",
    signIn: "Melden Sie sich an, um {app} zu öffnen",
    signInBody:
      "Öffnen Sie {app} über den DSM-Desktop. Das Symbol meldet dieses Fenster mit Ihrem DSM-Konto an.",
    openDsm: "DSM öffnen",
    reachableTitle: "{app} ist erreichbar",
    reachable: "{app} öffnet sich jetzt in DSM. Sie können diesen Tab schließen.",
  },
};

function pageLanguage(request) {
  return /^de\b/i.test(String(request.headers["accept-language"] || "")) ? "de" : "en";
}

function pageText(request, key) {
  return PAGE_TEXTS[pageLanguage(request)][key].replaceAll("{app}", config.appTitle);
}

proxy.on("error", (error, request, response) => {
  log("warn", "proxy error", { error: error.message });
  if (response && !response.headersSent && response.writeHead) {
    response.writeHead(502, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    });
    response.end(
      page({
        language: pageLanguage(request),
        title: pageText(request, "starting"),
        heading: pageText(request, "starting"),
        body: `<p>${escapeHtml(pageText(request, "notAnswering"))}</p>`,
        // Inside the DSM window the wrapper shows the real state (starting, stopped, ...) and
        // reloads the app when it answers; standalone tabs simply retry.
        script:
          "if (window.parent !== window) { parent.postMessage({ type: 'bridge:unavailable' }," +
          " '*'); } else { setTimeout(function () { location.reload(); }, 3000); }",
      }),
    );
  } else if (response && response.destroy) {
    response.destroy();
  }
});

/**
 * Neutral page for the bridge's own responses. It must not carry any app branding: the bridge
 * serves every packaged app the same way.
 */
function page({ language, title, heading, body, script = "" }) {
  return `<!doctype html>
<html lang="${language}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${escapeHtml(title)}</title>
<style>
:root{color-scheme:light}
body{font:14px/1.5 -apple-system,"Segoe UI",Roboto,system-ui,sans-serif;background:#f4f6f8;color:#3c4554;
margin:0;display:grid;place-items:center;min-height:100vh;padding:24px;box-sizing:border-box}
main{max-width:420px;text-align:center}
h1{margin:0 0 6px;font-size:16px;font-weight:600;color:#1f2a37}
p{margin:0 0 6px;color:#5b6676}
a{color:#057feb}
</style></head><body><main>
<h1>${escapeHtml(heading)}</h1>
${body}
</main>${script ? `<script>${script}</script>` : ""}</body></html>`;
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function isSecure(request) {
  return (
    Boolean(request.socket.encrypted) ||
    String(request.headers["x-forwarded-proto"] || "").toLowerCase() === "https"
  );
}

function ingress(request, prefix) {
  const headers = request.headers;
  const scheme = isSecure(request) ? "https" : "http";
  const address = headers["x-real-ip"] || request.socket.remoteAddress;
  for (const key of Object.keys(headers)) {
    if (key === "forwarded" || key.startsWith("x-forwarded-")) delete headers[key];
  }
  headers["x-forwarded-proto"] = scheme;
  headers["x-forwarded-host"] = headers.host;
  headers["x-forwarded-port"] =
    /:(\d+)$/.exec(headers.host)?.[1] || (scheme === "https" ? "443" : "80");
  headers["x-forwarded-for"] = address;
  if (prefix) headers["x-forwarded-prefix"] = prefix;
  request._bridgePrefix = prefix;
}

function proxyOriginAllowed(request) {
  const { origin, host } = request.headers;
  if (!origin && (crossSite(request.headers) || request.headers["sec-fetch-site"] === "same-site"))
    return false;
  return sameOrigin(origin, host, isSecure(request) ? "https" : "http", config.allowedOrigins);
}

function refuseCrossSite(response) {
  response.writeHead(403, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end("Cross-site request refused.\n");
}

function unauthorized(response, request) {
  const login = dsmAddress(
    String(request.headers.host || ""),
    isSecure(request),
    config.ownOrigin,
    { http: config.dsmHttpPort, https: config.dsmHttpsPort },
    config.appId,
  );
  response.writeHead(401, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(
    page({
      language: pageLanguage(request),
      title: pageText(request, "signInTitle"),
      heading: pageText(request, "signIn"),
      body:
        `<p>${escapeHtml(pageText(request, "signInBody"))}</p>` +
        `<p><a href="${escapeHtml(login)}">${escapeHtml(pageText(request, "openDsm"))}</a></p>`,
      // Inside the DSM window the user is still signed in to DSM: ask the wrapper for a fresh
      // bridge session instead of showing this page (sessions end after idling or a restart).
      // The message names no secret, and the window may be on another port than the app.
      // Opened directly on the app's own ports, go to DSM, which opens the app after sign-in.
      script:
        "if (window.parent !== window) { document.body.style.visibility = 'hidden';" +
        " parent.postMessage({ type: 'bridge:reauth' }, '*'); }" +
        (config.ownOrigin
          ? ` else { location.replace(${JSON.stringify(login).replace(/</g, "\\u003c")}); }`
          : ""),
    }),
  );
}

async function exchange(request, response, action) {
  const origin = framingOrigin(request.headers.origin, request.headers.host);
  if (
    request.method !== "POST" ||
    !origin ||
    origin !== request.headers.origin ||
    !origin.startsWith(isSecure(request) ? "https:" : "http:") ||
    crossSite(request.headers)
  ) {
    return refuseCrossSite(response);
  }
  // Only a grant minted by the package CGI on this exact origin may open a session.
  const headers = {
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Credentials": "true",
    Vary: "Origin",
  };
  const path = `${request._bridgePrefix}/`;
  const secure = isSecure(request);
  const cookies = [];
  let ok = false;
  if (action === "/__bridge_logout") {
    ok = auth.logout(request, origin);
    if (ok) cookies.push(`${auth.cookie("", secure, path)}; Max-Age=0`);
  } else {
    let selector = "";
    for await (const chunk of request) {
      selector += chunk;
      if (selector.length > 16) return refuseCrossSite(response);
    }
    const grant = auth.grant(request, selector);
    if (grant) {
      cookies.push(
        `${grant.name}=; Path=${path}; HttpOnly; SameSite=Strict; Max-Age=0${secure ? "; Secure" : ""}`,
      );
      if (action === "/__bridge_refresh") {
        ok = auth.refresh(request, grant.token);
      } else {
        const key = auth.login(grant.token, origin, request);
        if (key) {
          cookies.push(auth.cookie(key, secure, path));
          ok = true;
        }
      }
    }
  }
  if (cookies.length) headers["Set-Cookie"] = cookies;
  response.writeHead(ok ? 204 : 401, headers);
  response.end();
}

async function publicHandler(request, response) {
  try {
    const url = new URL(request.url || "/", "http://localhost");
    if (url.pathname === "/__bridge_ping") {
      response.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "Access-Control-Allow-Origin": "*",
      });
      response.end(JSON.stringify({ ok: true }));
      return;
    }
    if (request.method === "GET" && url.pathname === "/__bridge_reachable") {
      // Opened from the DSM window when it cannot reach the app's own address, typically because
      // the browser does not trust the certificate there yet. Once the visitor has accepted it,
      // the page closes itself; the window notices the address answers and opens the app.
      response.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      response.end(
        page({
          language: pageLanguage(request),
          title: pageText(request, "reachableTitle"),
          heading: pageText(request, "reachableTitle"),
          body: `<p>${escapeHtml(pageText(request, "reachable"))}</p>`,
          script: "if (window.opener) window.close();",
        }),
      );
      return;
    }

    if (["/__bridge_login", "/__bridge_refresh", "/__bridge_logout"].includes(url.pathname)) {
      return await exchange(request, response, url.pathname);
    }
    const identity = auth.authenticate(request);
    if (!identity) {
      const target = ownPublicTarget(request);
      if (target && ["GET", "HEAD", "POST"].includes(request.method)) {
        makeAnonymous(request);
        request.url = target;
        request._bridgePrefix = "";
        proxy.web(request, response);
        return;
      }
      unauthorized(response, request);
      return;
    }
    if (
      config.authMode !== "none" &&
      unsafeMethod(request.method) &&
      !proxyOriginAllowed(request)
    ) {
      refuseCrossSite(response);
      return;
    }

    if (config.identityHeaders && identity.user && !identitySecret)
      return sendJson(response, 503, { error: "identity-not-ready" });
    const untrack = auth.track(identity.key, () => response.destroy());
    response.once("close", untrack);
    applyIdentity(request.headers, identity, config.identityHeaders, identitySecret);
    const cookie = appCookies(request.headers.cookie);
    if (cookie) {
      request.headers.cookie = cookie;
    } else {
      delete request.headers.cookie;
    }
    // Keep the backend rooted at / so unmodified OCI images do not need to
    // know about the DSM package subpath.
    request._bridgeFrame = identity.frame;
    proxy.web(request, response);
  } catch (error) {
    log("warn", "public request failed", { error: error.message });
    if (!response.headersSent) {
      response.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("The bridge could not authenticate this request.\n");
    } else {
      response.destroy();
    }
  }
}

/**
 * The app paths listed in publicPaths, for devices that fetch them without a DSM session. They
 * reach the app without identity headers and with only explicitly public cookies.
 */
function anonymousHandler(request, response) {
  const target = publicTarget(request.url, config.publicPaths);
  if (!target || !["GET", "HEAD", "POST"].includes(request.method)) {
    response.writeHead(404, {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
    });
    response.end("Not found\n");
    return;
  }
  makeAnonymous(request);
  request.url = target;
  proxy.web(request, response);
}

async function upgradeHandler(request, socket, head) {
  try {
    const identity = auth.authenticate(request);
    if (!identity) {
      const target = ownPublicTarget(request);
      if (target) {
        makeAnonymous(request);
        request.url = target;
        proxy.ws(request, socket, head);
        return;
      }
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      return;
    }
    if (config.authMode !== "none" && !proxyOriginAllowed(request)) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }

    if (config.identityHeaders && identity.user && !identitySecret)
      return socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
    applyIdentity(request.headers, identity, config.identityHeaders, identitySecret);
    const cookie = appCookies(request.headers.cookie);
    if (cookie) {
      request.headers.cookie = cookie;
    } else {
      delete request.headers.cookie;
    }
    const untrack = auth.track(identity.key, () => socket.destroy());
    socket.once("close", untrack);
    proxy.ws(request, socket, head);
  } catch (error) {
    log("warn", "websocket authentication failed", { error: error.message });
    socket.destroy();
  }
}

const route = config.ownOrigin ? "/__app" : "/__proxy";
async function startProxy(port) {
  const server = http.createServer((request, response) => {
    const url = requestUrl(request.url);
    if (!url) {
      sendJson(response, 400, { error: "bad request" });
      return;
    }
    if (url.pathname.startsWith(`${route}/`)) {
      ingress(request, config.prefix);
      request.url = url.pathname.slice(route.length) + url.search;
      publicHandler(request, response);
      return;
    }
    if (!config.ownOrigin && url.pathname.startsWith("/__public/")) {
      ingress(request, config.prefix.replace(/\/proxy$/, "/public"));
      // The raw path: publicTarget normalizes it itself before checking the allowed list.
      request.url = String(request.url).slice("/__public".length);
      anonymousHandler(request, response);
      return;
    }

    sendJson(response, 404, { error: "not found" });
  });
  server.on("upgrade", (request, socket, head) => {
    // Node hands the socket over without its own error handler, and http-proxy adds one only
    // once the app accepts the upgrade. A browser that gives up while the app is still starting
    // resets the socket, which would otherwise end the bridge.
    socket.on("error", (error) => {
      log("debug", "websocket client error", { error: error.message });
    });
    const url = requestUrl(request.url);
    if (!url) {
      socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      return;
    }
    if (url.pathname.startsWith(`${route}/`)) {
      ingress(request, config.prefix);
      request.url = url.pathname.slice(route.length) + url.search;
      upgradeHandler(request, socket, head);
      return;
    }
    socket.destroy();
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return server;
}

process.on("message", (message) => {
  if (message.type === "grant") {
    identitySecret = message.secret;
    auth.mint(message.identity, message.token);
  } else if (message.type === "revoke") {
    auth.revoke(message.user);
  }
  process.send(message.id);
});
await listenWithRetry(startProxy, config.controlPort, 20_000);
process.send("ready");
