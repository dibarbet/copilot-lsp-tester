// Low-level client for the Roslyn language server.
//
// Spawns `dotnet <Microsoft.CodeAnalysis.LanguageServer.dll> --stdio ...`, speaks the
// LSP wire protocol (Content-Length framed JSON-RPC over stdin/stdout), tracks pending
// requests so callers can await responses, and auto-answers the infrastructure requests
// the server sends back to the client (workspace/configuration, window/workDoneProgress/create,
// client/registerCapability, ...) so project loading and progress reporting don't stall.
//
// It is intentionally "dumb" about higher level state: it just emits a `message` event for
// every frame in either direction. The LspInstance wrapper is responsible for buffering,
// fan-out to the renderer, and wait-for helpers.

import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

const SERVER_DLL_NAME = "Microsoft.CodeAnalysis.LanguageServer.dll";

/**
 * Resolve the path to the built language server dll.
 *
 * Accepts any of:
 *   - a direct path to Microsoft.CodeAnalysis.LanguageServer.dll
 *   - a directory that already contains that dll (e.g. .../Debug/net10.0)
 *   - a repo root / worktree path (we search artifacts/bin/...)
 *   - a path to artifacts/bin/Microsoft.CodeAnalysis.LanguageServer
 *
 * @returns {{ dllPath: string, candidates: Array<{path:string, mtimeMs:number, configuration:string, tfm:string}> }}
 */
export function resolveServerDll({ serverPath, repoRoot, configuration } = {}) {
    const tried = [];

    const direct = serverPath && serverPath.toLowerCase().endsWith(".dll") ? serverPath : null;
    if (direct) {
        if (!existsSync(direct)) {
            throw new Error(`Server dll not found at '${direct}'.`);
        }
        return { dllPath: path.resolve(direct), candidates: [] };
    }

    // Build the list of base directories under which we will look for artifacts/bin.
    const bases = [];
    const pushBase = (p) => {
        if (p && !bases.includes(p)) bases.push(p);
    };

    for (const candidate of [serverPath, repoRoot]) {
        if (!candidate) continue;
        const resolved = path.resolve(candidate);
        tried.push(resolved);
        if (!existsSync(resolved)) continue;

        // The directory may itself contain the dll (a publish/build output dir).
        const directDll = path.join(resolved, SERVER_DLL_NAME);
        if (existsSync(directDll)) {
            return { dllPath: directDll, candidates: [] };
        }

        // The directory may be the .../artifacts/bin/Microsoft.CodeAnalysis.LanguageServer dir.
        if (path.basename(resolved) === "Microsoft.CodeAnalysis.LanguageServer") {
            pushBase(path.dirname(path.dirname(resolved))); // -> repo root
        }
        pushBase(resolved);
    }

    if (bases.length === 0) {
        throw new Error(
            "No serverPath or repoRoot provided (or they do not exist). Provide a path to " +
                `${SERVER_DLL_NAME}, to its output directory, or to the repo root / worktree.`
        );
    }

    const candidates = [];
    for (const base of bases) {
        const binDir = path.join(base, "artifacts", "bin", "Microsoft.CodeAnalysis.LanguageServer");
        if (!existsSync(binDir)) continue;
        // Layout: <binDir>/<Configuration>/<tfm>/Microsoft.CodeAnalysis.LanguageServer.dll
        for (const config of safeReadDirs(binDir)) {
            const configDir = path.join(binDir, config);
            for (const tfm of safeReadDirs(configDir)) {
                const dll = path.join(configDir, tfm, SERVER_DLL_NAME);
                if (existsSync(dll)) {
                    candidates.push({
                        path: dll,
                        mtimeMs: statSync(dll).mtimeMs,
                        configuration: config,
                        tfm,
                    });
                }
            }
        }
    }

    if (candidates.length === 0) {
        throw new Error(
            `Could not find ${SERVER_DLL_NAME} under artifacts/bin/Microsoft.CodeAnalysis.LanguageServer ` +
                `for any of: ${bases.join(", ")}. Build the server first ` +
                `(e.g. \`dotnet build src/LanguageServer/Microsoft.CodeAnalysis.LanguageServer\`).`
        );
    }

    let filtered = candidates;
    if (configuration) {
        const wanted = filtered.filter(
            (c) => c.configuration.toLowerCase() === String(configuration).toLowerCase()
        );
        if (wanted.length > 0) filtered = wanted;
    }
    filtered.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return { dllPath: filtered[0].path, candidates: filtered };
}

function safeReadDirs(dir) {
    try {
        return readdirSync(dir, { withFileTypes: true })
            .filter((e) => e.isDirectory())
            .map((e) => e.name);
    } catch {
        return [];
    }
}

export class RoslynLspClient extends EventEmitter {
    /**
     * @param {object} opts
     * @param {string} opts.dllPath        Absolute path to the server dll.
     * @param {string[]} [opts.serverArgs] Extra CLI args passed to the server (after --stdio).
     * @param {string} [opts.dotnetPath]   Override for the `dotnet` executable.
     * @param {string} [opts.cwd]          Working directory for the server process.
     * @param {boolean} [opts.autoRespond] Auto-answer server->client infra requests (default true).
     * @param {Record<string,string>} [opts.env] Extra environment variables.
     */
    constructor(opts) {
        super();
        this.dllPath = opts.dllPath;
        this.serverArgs = opts.serverArgs ?? [];
        this.dotnetPath = opts.dotnetPath || "dotnet";
        this.cwd = opts.cwd || path.dirname(opts.dllPath);
        this.autoRespond = opts.autoRespond !== false;
        this.env = opts.env || {};

        this.child = null;
        this.status = "stopped"; // stopped | starting | running | exited | error
        this.pid = null;
        this.exitInfo = null;
        this.startedAt = null;

        this._stdoutBuf = Buffer.alloc(0);
        this._stderrLine = "";
        this._nextId = 1;
        this._pending = new Map(); // id -> { resolve, reject, timer, method }
    }

    /** The full argv (for display / logging). */
    get commandLine() {
        return [this.dotnetPath, this.dllPath, "--stdio", ...this.serverArgs];
    }

    start() {
        if (this.child) {
            throw new Error("Server already started.");
        }
        this._setStatus("starting");
        this.startedAt = Date.now();

        let settled = false;
        this._readyPromise = new Promise((resolve, reject) => {
            this._readyResolve = () => {
                if (settled) return;
                settled = true;
                resolve();
            };
            this._readyReject = (err) => {
                if (settled) return;
                settled = true;
                reject(err);
            };
        });

        const args = [this.dllPath, "--stdio", ...this.serverArgs];
        const child = spawn(this.dotnetPath, args, {
            cwd: this.cwd,
            stdio: ["pipe", "pipe", "pipe"],
            shell: false,
            env: { ...process.env, ...this.env },
        });
        this.child = child;

        child.on("spawn", () => {
            this.pid = child.pid;
            this._setStatus("running");
            this._readyResolve();
        });

        child.stdout.on("data", (chunk) => this._onStdout(chunk));
        child.stderr.on("data", (chunk) => this._onStderr(chunk));

        child.on("error", (err) => {
            this.exitInfo = { error: String(err && err.message ? err.message : err) };
            this._setStatus("error");
            this._readyReject(new Error(`Failed to start server: ${this.exitInfo.error}`));
            this._rejectAllPending(new Error(`Server process error: ${this.exitInfo.error}`));
        });

        child.on("exit", (code, signal) => {
            this.exitInfo = { code, signal };
            this.child = null;
            this._setStatus("exited");
            this._readyReject(new Error(`Server exited (code=${code}, signal=${signal}) during startup.`));
            this._rejectAllPending(
                new Error(`Server exited (code=${code}, signal=${signal}) before responding.`)
            );
        });

        return { pid: child.pid, commandLine: this.commandLine };
    }

    /** Resolves once the process has spawned (status running), rejects if it failed to start. */
    whenReady() {
        return this._readyPromise || Promise.resolve();
    }

    async stop({ graceful = true, timeoutMs = 3000 } = {}) {
        const child = this.child;
        if (!child) return;
        if (graceful) {
            try {
                // Best-effort LSP shutdown handshake. `shutdown` takes no params — pass none so we
                // never put `params: null` on the wire (which crashes the server's JSON-RPC reader).
                await this.sendRequest("shutdown", undefined, 1500).catch(() => {});
                this.sendNotification("exit");
            } catch {
                // ignore
            }
        }
        await new Promise((resolve) => {
            let done = false;
            const finish = () => {
                if (done) return;
                done = true;
                resolve();
            };
            const timer = setTimeout(() => {
                try {
                    child.kill("SIGKILL");
                } catch {
                    // ignore
                }
                finish();
            }, timeoutMs);
            child.once("exit", () => {
                clearTimeout(timer);
                finish();
            });
        });
    }

    /** Send a request and resolve with the full JSON-RPC response object (result OR error). */
    sendRequest(method, params, timeoutMs = 30000) {
        const id = `rqc-${this._nextId++}`;
        const message = { jsonrpc: "2.0", id, method };
        // JSON-RPC 2.0 requires `params` to be a structured value (object/array) when present;
        // an explicit `null` is invalid and makes StreamJsonRpc's reader throw
        // "Unexpected value kind: Null", crashing the server. Omit it instead.
        if (params !== undefined && params !== null) message.params = params;
        const promise = new Promise((resolve, reject) => {
            let timer = null;
            if (timeoutMs && timeoutMs > 0) {
                timer = setTimeout(() => {
                    this._pending.delete(id);
                    reject(
                        new Error(
                            `Timed out after ${timeoutMs}ms waiting for response to '${method}' (id ${id}).`
                        )
                    );
                }, timeoutMs);
            }
            this._pending.set(id, { resolve, reject, timer, method });
        });
        this._write(message, { direction: "send", kind: "request", method, id });
        return promise;
    }

    sendNotification(method, params) {
        const message = { jsonrpc: "2.0", method };
        // See sendRequest: never emit `params: null` (invalid JSON-RPC; crashes the server reader).
        if (params !== undefined && params !== null) message.params = params;
        this._write(message, { direction: "send", kind: "notification", method });
    }

    /**
     * Send an arbitrary JSON-RPC message exactly as supplied by the caller.
     * If `waitForResponse` is set and the message is a request (has id+method), the returned
     * promise resolves with the matching response.
     */
    sendRaw(message, { waitForResponse = false, timeoutMs = 30000 } = {}) {
        if (typeof message === "string") {
            message = JSON.parse(message);
        }
        if (message == null || typeof message !== "object") {
            throw new Error("Raw message must be a JSON object (or array for a batch).");
        }
        const isArray = Array.isArray(message);
        if (!isArray && message.jsonrpc === undefined) {
            message.jsonrpc = "2.0";
        }
        const hasId = !isArray && message.id !== undefined && message.id !== null;
        const isRequest = hasId && typeof message.method === "string";
        const kind = isArray
            ? "batch"
            : typeof message.method === "string"
              ? hasId
                  ? "request"
                  : "notification"
              : "response";

        let promise = null;
        if (waitForResponse && isRequest) {
            const id = message.id;
            promise = new Promise((resolve, reject) => {
                let timer = null;
                if (timeoutMs && timeoutMs > 0) {
                    timer = setTimeout(() => {
                        this._pending.delete(id);
                        reject(
                            new Error(`Timed out after ${timeoutMs}ms waiting for response to id ${id}.`)
                        );
                    }, timeoutMs);
                }
                this._pending.set(id, { resolve, reject, timer, method: message.method });
            });
        }
        this._write(message, {
            direction: "send",
            kind,
            method: isArray ? undefined : message.method,
            id: hasId ? message.id : undefined,
        });
        return promise;
    }

    /** Manually respond to a server->client request (used when autoRespond is disabled). */
    respond(id, result, error) {
        const message = { jsonrpc: "2.0", id };
        if (error !== undefined && error !== null) message.error = error;
        else message.result = result === undefined ? null : result;
        this._write(message, { direction: "send", kind: "response", id });
    }

    // --- internals ---------------------------------------------------------

    _setStatus(status) {
        this.status = status;
        this.emit("status", status, this.exitInfo);
    }

    _onStdout(chunk) {
        this._stdoutBuf = Buffer.concat([this._stdoutBuf, chunk]);
        // Drain as many complete frames as are buffered.
        while (true) {
            const headerEnd = this._stdoutBuf.indexOf("\r\n\r\n");
            if (headerEnd === -1) return;
            const header = this._stdoutBuf.slice(0, headerEnd).toString("ascii");
            const match = /content-length:\s*(\d+)/i.exec(header);
            if (!match) {
                // Unexpected; skip past this header to resync.
                this._stdoutBuf = this._stdoutBuf.slice(headerEnd + 4);
                continue;
            }
            const length = parseInt(match[1], 10);
            const bodyStart = headerEnd + 4;
            if (this._stdoutBuf.length < bodyStart + length) return; // wait for more bytes
            const body = this._stdoutBuf.slice(bodyStart, bodyStart + length).toString("utf8");
            this._stdoutBuf = this._stdoutBuf.slice(bodyStart + length);
            let parsed;
            try {
                parsed = JSON.parse(body);
            } catch (err) {
                this.emit("message", {
                    direction: "recv",
                    kind: "error",
                    summary: "Failed to parse server frame",
                    payload: { error: String(err), body },
                });
                continue;
            }
            this._handleIncoming(parsed);
        }
    }

    _onStderr(chunk) {
        this._stderrLine += chunk.toString("utf8");
        let idx;
        while ((idx = this._stderrLine.indexOf("\n")) !== -1) {
            const line = this._stderrLine.slice(0, idx).replace(/\r$/, "");
            this._stderrLine = this._stderrLine.slice(idx + 1);
            if (line.length === 0) continue;
            this.emit("message", {
                direction: "recv",
                kind: "stderr",
                summary: line.length > 200 ? line.slice(0, 200) + "…" : line,
                payload: line,
            });
        }
    }

    _handleIncoming(msg) {
        const isResponse =
            msg && msg.id !== undefined && (("result" in msg) || ("error" in msg)) && msg.method === undefined;
        if (isResponse) {
            const pend = this._pending.get(msg.id);
            if (pend) {
                clearTimeout(pend.timer);
                this._pending.delete(msg.id);
                pend.resolve(msg);
            }
            this.emit("message", {
                direction: "recv",
                kind: "response",
                id: msg.id,
                summary: msg.error ? `error response (id ${msg.id})` : `response (id ${msg.id})`,
                payload: msg,
            });
            return;
        }

        const isRequest = msg && typeof msg.method === "string" && msg.id !== undefined && msg.id !== null;
        if (isRequest) {
            this.emit("message", {
                direction: "recv",
                kind: "request",
                id: msg.id,
                method: msg.method,
                summary: `server→client request: ${msg.method} (id ${msg.id})`,
                payload: msg,
            });
            if (this.autoRespond) {
                this._autoRespond(msg);
            }
            return;
        }

        // Notification (method, no id).
        this.emit("message", {
            direction: "recv",
            kind: "notification",
            method: msg.method,
            summary: `server→client notification: ${msg.method}`,
            payload: msg,
        });
    }

    _autoRespond(msg) {
        let result = null;
        if (msg.method === "workspace/configuration") {
            const items = (msg.params && msg.params.items) || [];
            result = items.map(() => null);
        }
        // window/workDoneProgress/create, client/(un)registerCapability,
        // window/showMessageRequest, and other infra requests all accept a null result.
        this.respond(msg.id, result);
    }

    _write(message, meta) {
        const child = this.child;
        if (!child || !child.stdin.writable) {
            throw new Error("Server is not running; cannot send message.");
        }
        const json = JSON.stringify(message);
        const body = Buffer.from(json, "utf8");
        const head = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii");
        child.stdin.write(Buffer.concat([head, body]));
        this.emit("message", {
            direction: meta.direction,
            kind: meta.kind,
            method: meta.method,
            id: meta.id,
            summary:
                meta.kind === "request"
                    ? `client→server request: ${meta.method} (id ${meta.id})`
                    : meta.kind === "notification"
                      ? `client→server notification: ${meta.method}`
                      : meta.kind === "response"
                        ? `client→server response (id ${meta.id})`
                        : meta.kind,
            payload: message,
        });
    }

    _rejectAllPending(err) {
        for (const [, pend] of this._pending) {
            clearTimeout(pend.timer);
            pend.reject(err);
        }
        this._pending.clear();
    }
}
