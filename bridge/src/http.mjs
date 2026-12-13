export function log(level, message, extra = {}) {
  console.log(
    JSON.stringify({
      time: new Date().toISOString(),
      level,
      message,
      ...extra,
    }),
  );
}

export function sendJson(response, status, body) {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Length": Buffer.byteLength(payload),
  });
  response.end(payload);
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export async function listenWithRetry(start, port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await start(port);
    } catch (error) {
      if (error.code !== "EADDRINUSE" || Date.now() >= deadline) {
        throw error;
      }
      log("info", "port busy, waiting for the previous container", { port });
      await sleep(500);
    }
  }
}
