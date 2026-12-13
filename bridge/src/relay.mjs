import http from "node:http";

// Each side has its own HTTP connection and framing. Node decodes chunked bodies
// on input and selects the framing again on output.
function stripHopHeaders(headers) {
  for (const name of (headers.connection || "").split(",")) {
    delete headers[name.trim().toLowerCase()];
  }
  delete headers.connection;
  delete headers["keep-alive"];
  delete headers["proxy-authenticate"];
  delete headers["proxy-authorization"];
  delete headers["proxy-connection"];
  delete headers.te;
  delete headers.trailer;
  delete headers["transfer-encoding"];
  delete headers.upgrade;
}

// After an upgrade request Node gives us a raw socket, even for an HTTP rejection.
// Write the parsed, policy-filtered headers, preserving separate Set-Cookie lines.
function reply(socket, response, accepted) {
  const { statusCode, statusMessage, headers } = response;
  let head = `HTTP/1.1 ${statusCode} ${statusMessage}\r\n`;
  for (const [name, value] of Object.entries(headers)) {
    for (const item of Array.isArray(value) ? value : [value]) {
      head += `${name}: ${item}\r\n`;
    }
  }
  head += accepted ? "Connection: Upgrade\r\nUpgrade: websocket\r\n" : "Connection: close\r\n";
  socket.write(head + "\r\n", "latin1");
}

/** Stream to the configured loopback app only. Never resolve a target from the request. */
export function createRelay({ port, responsePolicy, onError }) {
  return function forward(request, client, head) {
    const upgrade = head !== undefined;
    const headers = { ...request.headers };
    stripHopHeaders(headers);
    delete headers.expect; // The server already handled 100-continue.
    if (upgrade) {
      headers.connection = "Upgrade";
      headers.upgrade = "websocket";
      delete headers["content-length"];
    } else if (request.headers["transfer-encoding"]) {
      // GET and DELETE streams would otherwise default to no body.
      headers["transfer-encoding"] = "chunked";
    }
    const outgoing = http.request({
      host: "127.0.0.1",
      port,
      method: request.method,
      path: request.url,
      headers,
      agent: false,
    });
    client.once("close", () => outgoing.destroy());
    // An upgraded HTTP server socket can stay half-open when the browser leaves
    // before the app answers. Once connected, pipe handles the two directions.
    const abandon = () => client.destroy();
    if (upgrade) client.once("end", abandon);
    request.once("error", () => outgoing.destroy());
    outgoing.on("error", (error) => {
      if (!client.destroyed) onError(error, request, client);
    });
    outgoing.on("response", (response) => {
      if (client.destroyed) return response.destroy();
      if (response.statusCode < 200) {
        response.destroy();
        return onError(new Error("invalid app response status"), request, client);
      }
      client.once("close", () => response.destroy());
      response.on("error", () => client.destroy());
      stripHopHeaders(response.headers);
      responsePolicy(response, request);
      if (upgrade) reply(client, response, false);
      else client.writeHead(response.statusCode, response.statusMessage, response.headers);
      response.pipe(client);
    });
    outgoing.on("upgrade", (response, upstream, first) => {
      if (!upgrade || response.headers.upgrade?.toLowerCase() !== "websocket") {
        upstream.destroy();
        return onError(new Error("unexpected app upgrade"), request, client);
      }
      if (client.destroyed) return upstream.destroy();
      client.off("end", abandon);
      client.once("close", () => upstream.destroy());
      upstream.on("error", () => client.destroy());
      upstream.once("close", () => {
        if (!upstream.readableEnded) client.destroy();
      });
      stripHopHeaders(response.headers);
      delete response.headers["content-length"];
      responsePolicy(response, request);
      reply(client, response, true);
      // Either HTTP parser may already have read the first WebSocket bytes.
      if (first.length) client.write(first);
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    if (upgrade) outgoing.end();
    else request.pipe(outgoing);
  };
}
