// Per-canvas-instance state: owns the message buffer, a stable event bus (so the renderer's
// SSE stream survives server restarts), wait-for helpers, and the server lifecycle. Both the
// agent-callable actions and the renderer HTTP server talk to this object.

import { EventEmitter } from "node:events";
import { RoslynLspClient, resolveServerDll } from "./lspClient.mjs";

const MAX_MESSAGES = 5000;

export class LspInstance {
    constructor(instanceId) {
        this.instanceId = instanceId;
        this.bus = new EventEmitter();
        this.bus.setMaxListeners(0);
        this.messages = [];
        this._seq = 0;
        this.client = null;
        this.status = "stopped";
        this.exitInfo = null;
        this.startOptions = null;
        this.resolvedDll = null;
        this.commandLine = null;
        this.startedAt = null;
        this._waiters = []; // { predicate, resolve, timer }
    }

    // --- lifecycle ---------------------------------------------------------

    /**
     * Resolve + spawn the server. Replaces any existing process.
     * @returns {{ pid:number, dllPath:string, commandLine:string[], candidates:any[] }}
     */
    async start(options = {}) {
        if (this.client && (this.status === "running" || this.status === "starting")) {
            await this.stop();
        }

        const { dllPath, candidates } = resolveServerDll({
            serverPath: options.serverPath,
            repoRoot: options.repoRoot,
            configuration: options.configuration,
        });

        const serverArgs = buildServerArgs(options);
        const client = new RoslynLspClient({
            dllPath,
            serverArgs,
            dotnetPath: options.dotnetPath,
            cwd: options.cwd,
            autoRespond: options.autoRespond !== false,
            env: options.env,
        });

        this.client = client;
        this.resolvedDll = dllPath;
        this.startOptions = options;
        this.candidates = candidates;

        client.on("message", (m) => this._record(m));
        client.on("status", (status, exitInfo) => {
            this.status = status;
            this.exitInfo = exitInfo || null;
            if (status === "exited" || status === "error") {
                this._failWaiters(new Error(`Server ${status}.`));
            }
            this.bus.emit("status", this.snapshotStatus());
        });

        const { pid, commandLine } = client.start();
        this.commandLine = commandLine;
        this.startedAt = Date.now();
        await client.whenReady();
        this.status = client.status;

        // Surface a synthetic info record so the timeline shows the launch.
        this._record({
            direction: "meta",
            kind: "info",
            summary: `Started server (pid ${pid}): ${commandLine.join(" ")}`,
            payload: { pid, commandLine, dllPath },
        });

        return { pid, dllPath, commandLine, candidates };
    }

    async stop(opts) {
        if (!this.client) return;
        const client = this.client;
        await client.stop(opts).catch(() => {});
        this._record({
            direction: "meta",
            kind: "info",
            summary: "Stopped server.",
            payload: { exitInfo: client.exitInfo },
        });
        this.status = "stopped";
        this.bus.emit("status", this.snapshotStatus());
    }

    // --- sending -----------------------------------------------------------

    requireClient() {
        if (!this.client || this.status !== "running") {
            throw new Error("Server is not running. Call start_server first.");
        }
        return this.client;
    }

    async sendRequest(method, params, timeoutMs) {
        return this.requireClient().sendRequest(method, params, timeoutMs);
    }

    sendNotification(method, params) {
        return this.requireClient().sendNotification(method, params);
    }

    sendRaw(message, opts) {
        return this.requireClient().sendRaw(message, opts);
    }

    respond(id, result, error) {
        return this.requireClient().respond(id, result, error);
    }

    // --- buffer / query ----------------------------------------------------

    _record(m) {
        const record = {
            seq: ++this._seq,
            time: new Date().toISOString(),
            direction: m.direction, // send | recv | meta
            kind: m.kind, // request | response | notification | error | stderr | info | batch
            method: m.method,
            id: m.id,
            summary: m.summary || m.kind,
            payload: m.payload,
        };
        this.messages.push(record);
        if (this.messages.length > MAX_MESSAGES) {
            this.messages.splice(0, this.messages.length - MAX_MESSAGES);
        }
        this.bus.emit("message", record);
        this._checkWaiters(record);
    }

    getMessages({ sinceSeq = 0, limit = 200, kinds, direction, methodContains, includePayload = true } = {}) {
        let items = this.messages.filter((m) => m.seq > sinceSeq);
        if (kinds && kinds.length) items = items.filter((m) => kinds.includes(m.kind));
        if (direction) items = items.filter((m) => m.direction === direction);
        if (methodContains) {
            const needle = methodContains.toLowerCase();
            items = items.filter((m) => (m.method || "").toLowerCase().includes(needle));
        }
        const total = items.length;
        if (limit > 0 && items.length > limit) items = items.slice(items.length - limit);
        const lastSeq = this.messages.length ? this.messages[this.messages.length - 1].seq : sinceSeq;
        return {
            messages: includePayload ? items : items.map(stripPayload),
            returned: items.length,
            totalMatching: total,
            lastSeq,
        };
    }

    clear() {
        this.messages = [];
        this.bus.emit("cleared");
    }

    // --- wait helpers ------------------------------------------------------

    /**
     * Resolve once a recorded message matches. Matching options:
     *   - method:        exact LSP method name (e.g. workspace/projectInitializationComplete)
     *   - direction:     send | recv (default recv)
     *   - containsText:  case-insensitive substring search within the serialized payload
     *   - sinceSeq:      only consider messages after this seq (also scans existing buffer)
     */
    waitForMessage({ method, direction = "recv", containsText, timeoutMs = 60000, sinceSeq = 0 } = {}) {
        const predicate = (m) => {
            if (sinceSeq && m.seq <= sinceSeq) return false;
            if (direction && m.direction !== direction) return false;
            if (method && m.method !== method) return false;
            if (containsText) {
                const hay = (typeof m.payload === "string" ? m.payload : JSON.stringify(m.payload || "")).toLowerCase();
                if (!hay.includes(containsText.toLowerCase())) return false;
            }
            return true;
        };

        // Already in the buffer?
        const existing = this.messages.find(predicate);
        if (existing) return Promise.resolve(existing);

        return new Promise((resolve, reject) => {
            const waiter = { predicate, resolve, reject, timer: null };
            if (timeoutMs && timeoutMs > 0) {
                waiter.timer = setTimeout(() => {
                    this._waiters = this._waiters.filter((w) => w !== waiter);
                    reject(
                        new Error(
                            `Timed out after ${timeoutMs}ms waiting for message ` +
                                `(method=${method ?? "*"}, contains=${containsText ?? "*"}).`
                        )
                    );
                }, timeoutMs);
            }
            this._waiters.push(waiter);
        });
    }

    _checkWaiters(record) {
        if (this._waiters.length === 0) return;
        const remaining = [];
        for (const w of this._waiters) {
            if (w.predicate(record)) {
                clearTimeout(w.timer);
                w.resolve(record);
            } else {
                remaining.push(w);
            }
        }
        this._waiters = remaining;
    }

    _failWaiters(err) {
        for (const w of this._waiters) {
            clearTimeout(w.timer);
            w.reject(err);
        }
        this._waiters = [];
    }

    // --- snapshots ---------------------------------------------------------

    snapshotStatus() {
        return {
            instanceId: this.instanceId,
            status: this.status,
            pid: this.client ? this.client.pid : null,
            dllPath: this.resolvedDll,
            commandLine: this.commandLine,
            uptimeMs: this.startedAt && this.status === "running" ? Date.now() - this.startedAt : null,
            messageCount: this.messages.length,
            pendingRequests: this.client ? this.client._pending.size : 0,
            exitInfo: this.exitInfo,
        };
    }
}

function stripPayload(m) {
    const { payload, ...rest } = m;
    return rest;
}

/** Translate friendly options into server CLI args. Raw extraArgs are appended verbatim. */
function buildServerArgs(options) {
    const args = [];
    if (options.logLevel) args.push("--logLevel", String(options.logLevel));
    if (options.extensionLogDirectory) args.push("--extensionLogDirectory", String(options.extensionLogDirectory));
    if (options.autoLoadProjects !== undefined && options.autoLoadProjects !== null && options.autoLoadProjects !== false) {
        args.push("--autoLoadProjects");
        if (typeof options.autoLoadProjects === "number") args.push(String(options.autoLoadProjects));
    }
    for (const ext of options.extensions || []) args.push("--extension", String(ext));
    if (Array.isArray(options.extraArgs)) args.push(...options.extraArgs.map(String));
    return args;
}
