// Per-instance local HTTP server backing the canvas web view.
//   GET  /           -> renderer SPA
//   GET  /api/state  -> { status, messages, instanceId }
//   GET  /events     -> SSE stream (message | status | cleared)
//   POST /api/send   -> { message, waitForResponse?, timeoutMs? }
//   POST /api/request-> { method, params?, timeoutMs? }
//   POST /api/start  -> start options
//   POST /api/stop   -> {}
//   POST /api/clear  -> {}
//
// Bound to 127.0.0.1 on an OS-assigned ephemeral port.

import { createServer } from "node:http";
import { renderHtml } from "./renderer.mjs";

export async function createRenderServer(instance) {
    const clients = new Set(); // active SSE responses

    const broadcast = (event, data) => {
        const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
        for (const res of clients) {
            try {
                res.write(payload);
            } catch {
                // ignore broken pipe; cleaned up on close
            }
        }
    };

    instance.bus.on("message", (m) => broadcast("message", m));
    instance.bus.on("status", (s) => broadcast("status", s));
    instance.bus.on("cleared", () => broadcast("cleared", {}));

    const server = createServer(async (req, res) => {
        try {
            const url = new URL(req.url, "http://localhost");
            const pathname = url.pathname;

            if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
                res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
                res.end(renderHtml(instance.instanceId));
                return;
            }

            if (req.method === "GET" && pathname === "/api/state") {
                return json(res, 200, {
                    instanceId: instance.instanceId,
                    status: instance.snapshotStatus(),
                    messages: instance.getMessages({ sinceSeq: 0, limit: 1000 }).messages,
                });
            }

            if (req.method === "GET" && pathname === "/events") {
                res.writeHead(200, {
                    "Content-Type": "text/event-stream",
                    "Cache-Control": "no-cache",
                    Connection: "keep-alive",
                });
                res.write(`retry: 2000\n\n`);
                res.write(`event: status\ndata: ${JSON.stringify(instance.snapshotStatus())}\n\n`);
                clients.add(res);
                const heartbeat = setInterval(() => {
                    try {
                        res.write(": ping\n\n");
                    } catch {
                        // ignore
                    }
                }, 15000);
                req.on("close", () => {
                    clearInterval(heartbeat);
                    clients.delete(res);
                });
                return;
            }

            if (req.method === "POST") {
                const body = await readJson(req);
                if (pathname === "/api/send") {
                    try {
                        const p = instance.sendRaw(body.message, {
                            waitForResponse: !!body.waitForResponse,
                            timeoutMs: body.timeoutMs ?? 30000,
                        });
                        const response = p ? await p : undefined;
                        return json(res, 200, { ok: true, response });
                    } catch (err) {
                        return json(res, 200, { error: String(err.message || err) });
                    }
                }
                if (pathname === "/api/request") {
                    try {
                        const response = await instance.sendRequest(body.method, body.params, body.timeoutMs ?? 30000);
                        return json(res, 200, { ok: true, response });
                    } catch (err) {
                        return json(res, 200, { error: String(err.message || err) });
                    }
                }
                if (pathname === "/api/start") {
                    try {
                        const out = await instance.start(body || {});
                        return json(res, 200, { ok: true, ...out });
                    } catch (err) {
                        return json(res, 200, { error: String(err.message || err) });
                    }
                }
                if (pathname === "/api/stop") {
                    await instance.stop();
                    return json(res, 200, { ok: true });
                }
                if (pathname === "/api/clear") {
                    instance.clear();
                    return json(res, 200, { ok: true });
                }
            }

            res.writeHead(404, { "Content-Type": "text/plain" });
            res.end("Not found");
        } catch (err) {
            json(res, 500, { error: String(err && err.message ? err.message : err) });
        }
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const url = `http://127.0.0.1:${port}/`;

    return {
        server,
        url,
        async close() {
            for (const res of clients) {
                try {
                    res.end();
                } catch {
                    // ignore
                }
            }
            clients.clear();
            await new Promise((resolve) => server.close(() => resolve()));
        },
    };
}

function json(res, status, obj) {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(obj));
}

function readJson(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
            if (chunks.length === 0) return resolve({});
            try {
                resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
            } catch (err) {
                reject(new Error("Invalid JSON body: " + err.message));
            }
        });
        req.on("error", reject);
    });
}
