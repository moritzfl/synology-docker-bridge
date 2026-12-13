import { SESSION_COOKIE_BASE, withoutBridgeCookies } from "./cookies.mjs";
import crypto from "node:crypto";

/**
 * Bridge sessions. The package CGI authenticates the DSM user, checks the app privilege and asks
 * the bridge for a one-time login token. The browser exchanges that token for an HttpOnly cookie.
 * Sessions end after {@code sessionSeconds} without a request, or when the bridge restarts; the
 * DSM window then re-mints one silently because the user is still signed in to DSM.
 *
 * A session is also only trusted for {@code verifySeconds} after the privilege was last checked.
 * The window re-checks in the background and renews it with another one-time token, so a user
 * whose access was revoked is shut out within that time, not only after idling.
 * The bridge never calls DSM itself, so DSM session/IP binding does not matter.
 */
export function createAuthenticator(config) {
  const oneTime = new Map();
  const sessions = new Map();
  const oneTimeMs = Math.max(10, config.oneTimeSeconds) * 1000;
  const sessionMs = Math.max(60, config.sessionSeconds) * 1000;
  const verifyMs = Math.max(60, config.verifySeconds || 1800) * 1000;
  const cookieName = config.sessionCookie || "dsm_bridge_session";

  function prune() {
    const now = Date.now();
    for (const [key, value] of oneTime) {
      if (value.expiresAt <= now) oneTime.delete(key);
    }
    for (const [key, value] of sessions) {
      if (value.expiresAt <= now || value.verifiedUntil <= now) {
        closeSockets(value);
        sessions.delete(key);
      }
    }
  }

  /** Streams and WebSockets authenticated only when opened. */
  function closeSockets(entry) {
    for (const close of entry.sockets) {
      close();
    }
    entry.sockets.clear();
  }

  function take(token) {
    prune();
    const entry = oneTime.get(token);
    oneTime.delete(token);
    return entry && entry.expiresAt > Date.now() ? entry : null;
  }

  /** The live session among the request's cookies, or null. */
  function find(request) {
    // Earlier versions set the cookie on Path=/, shared by every package; such a stale cookie
    // may arrive next to this package's own, so accept any value that is a live session.
    const now = Date.now();
    for (const value of cookieValues(request.headers.cookie, cookieName)) {
      const entry = sessions.get(value);
      if (!entry) {
        continue;
      }
      if (entry.expiresAt <= now || entry.verifiedUntil <= now) {
        closeSockets(entry);
        sessions.delete(value);
        continue;
      }
      entry.key = value;
      return entry;
    }
    return null;
  }

  function update(session, entry) {
    if (
      session.name !== entry.name ||
      session.email !== entry.email ||
      JSON.stringify(session.groups) !== JSON.stringify(entry.groups)
    )
      closeSockets(session);
    session.groups = entry.groups;
    session.name = entry.name;
    session.email = entry.email;
    session.verifiedUntil = Date.now() + verifyMs;
  }

  return {
    mint(identity, token = crypto.randomBytes(32).toString("hex")) {
      prune();
      const {
        user = "",
        groups = [],
        name = "",
        email = "",
      } = typeof identity === "string" ? { user: identity } : identity || {};
      oneTime.set(token, {
        origin: identity?.origin || "",
        user: String(user),
        groups: Array.isArray(groups) ? groups.map(String) : [],
        name: String(name || ""),
        email: String(email || ""),
        expiresAt: Date.now() + oneTimeMs,
      });
      return token;
    },

    /** `frame` is the DSM address the app is opened in, which may frame it during the session. */
    login(token, frame = "", request) {
      const entry = take(token);
      if (!entry || (entry.origin && entry.origin !== frame)) {
        return null;
      }
      const current = request && find(request);
      if (current && current.user === entry.user && current.frame === frame) {
        update(current, entry);
        current.expiresAt = Date.now() + sessionMs;
        return current.key;
      }
      if (current) this.logout(request);
      const session = crypto.randomBytes(32).toString("base64url");
      const now = Date.now();
      sessions.set(session, {
        user: entry.user,
        groups: entry.groups,
        name: entry.name,
        email: entry.email,
        frame: String(frame || ""),
        expiresAt: now + sessionMs,
        verifiedUntil: now + verifyMs,
        sockets: new Set(),
      });
      return session;
    },

    /** Registers how to end a live request; returns a function that removes it again. */
    track(key, close) {
      if (!key) {
        return () => {};
      }
      const entry = sessions.get(key);
      if (!entry) {
        close();
        return () => {};
      }
      entry.sockets.add(close);
      return () => entry.sockets.delete(close);
    },

    /** Ends sessions whose last privilege check or activity is too old, and their sockets. */
    sweep() {
      prune();
    },

    /** Renews the request's session with a fresh one-time token for the same user. */
    refresh(request, token) {
      const entry = take(token);
      const session = entry && find(request);
      if (!session || (entry.origin && entry.origin !== request.headers.origin)) {
        return false;
      }
      if (session.user !== entry.user || (entry.origin && session.frame !== entry.origin)) {
        if (entry.origin) this.logout(request);
        return false;
      }
      update(session, entry);
      return true;
    },

    logout(request, origin) {
      const session = find(request);
      if (!session || (origin && session.frame !== origin)) return false;
      closeSockets(session);
      sessions.delete(session.key);
      return true;
    },

    grant(request, selector) {
      const name = `${cookieName}_grant_${selector}`;
      const [proof] = cookieValues(request.headers.cookie, name);
      if (!/^[a-f0-9]{16}$/.test(selector) || !/^[a-f0-9]{48}$/.test(proof)) return null;
      const token = selector + proof;
      return oneTime.get(token)?.origin === request.headers.origin ? { token, name } : null;
    },

    /** Ends every session of a user, e.g. when DSM no longer grants the app. */
    revoke(user) {
      let count = 0;
      for (const [key, value] of sessions) {
        if (value.user === user) {
          closeSockets(value);
          sessions.delete(key);
          count++;
        }
      }
      // A token minted a moment earlier must not become a session after the privilege is gone.
      for (const [key, value] of oneTime) {
        if (value.user === user) oneTime.delete(key);
      }
      return count;
    },

    /** The session's identity when the request may pass, else null. */
    authenticate(request) {
      if (config.authMode === "none") {
        return { user: "", groups: [] };
      }
      const entry = find(request);
      if (!entry) {
        return null;
      }
      // Idle timeout, not a hard limit: someone using the app is never signed out mid-task.
      entry.expiresAt = Date.now() + sessionMs;
      return entry;
    },

    /** Drops every bridge session cookie, also other packages' on the same host. */
    stripCookies(cookie) {
      return withoutBridgeCookies(cookie, config.sessionCookieBase || SESSION_COOKIE_BASE);
    },

    cookie(session, secure = false, path = "/") {
      // A browser-session cookie: the bridge enforces the idle timeout, so the cookie must not
      // expire on its own while the app is in use. The path (or, for an app at the root of its
      // own ports, the name) keeps it to this package, so two packages open side by side never
      // replace each other's session.
      return (
        `${cookieName}=${session}; Path=${path}; HttpOnly; SameSite=Lax` +
        (secure ? "; Secure" : "")
      );
    },
  };
}

function cookieValues(header, name) {
  if (!header) {
    return [];
  }
  return header
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${name}=`))
    .map((part) => part.slice(name.length + 1))
    .filter(Boolean);
}
