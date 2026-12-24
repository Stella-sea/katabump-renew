const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { parse, stringify } = require('yaml');

const DEFAULT_HTTP_PORT = 17890;
const DEFAULT_CONTROLLER = '127.0.0.1:19090';
const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 5_000;
const COMPACT_PROXY_KEYS = [
    'type', 'server', 'port', 'uuid', 'network', 'tls', 'udp',
    'servername', 'flow', 'reality-opts', 'public-key', 'short-id',
    'client-fingerprint', 'dialer-proxy', 'skip-cert-verify', 'alpn'
];

function positiveInteger(value, fallback) {
    const parsed = Number(value);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function normalizeController(controller) {
    const value = String(controller || DEFAULT_CONTROLLER).trim();
    if (!/^[^:]+:\d+$/.test(value)) {
        throw new Error('MIHOMO_CONTROLLER must be HOST:PORT');
    }
    return value;
}

function normalizeCompactYaml(rawConfig) {
    let text = String(rawConfig || '').replace(/\r\n?/g, '\n').trim();
    text = text.replace(/\s+-\s+name:/g, '\n  - name:');
    for (const key of COMPACT_PROXY_KEYS) {
        const indent = ['public-key', 'short-id'].includes(key) ? '      ' : '    ';
        text = text.replace(
            new RegExp(`\\s+${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:`, 'g'),
            `\n${indent}${key}:`
        );
    }
    return text;
}

function parseMihomoConfig(rawConfig) {
    try {
        return parse(rawConfig);
    } catch (firstError) {
        const normalized = normalizeCompactYaml(rawConfig);
        if (normalized === rawConfig.trim()) throw firstError;
        try {
            return parse(normalized);
        } catch {
            throw firstError;
        }
    }
}

function getProxyNames(config) {
    if (!Array.isArray(config.proxies)) {
        throw new Error('MIHOMO_CONFIG must contain a proxies array');
    }

    const names = [];
    for (const proxy of config.proxies) {
        const name = typeof proxy === 'string' ? proxy : proxy && proxy.name;
        if (typeof name === 'string' && name.trim() && !names.includes(name.trim())) {
            names.push(name.trim());
        }
    }
    if (names.length === 0) {
        throw new Error('MIHOMO_CONFIG contains no named proxies');
    }
    return names;
}

function buildRuntimeConfig(rawConfig, {
    groupName = 'KATABUMP',
    httpPort = DEFAULT_HTTP_PORT,
    controller = DEFAULT_CONTROLLER
} = {}) {
    let config;
    try {
        config = parseMihomoConfig(rawConfig);
    } catch (error) {
        throw new Error(`MIHOMO_CONFIG YAML is invalid: ${error.message}`);
    }

    if (!config || typeof config !== 'object' || Array.isArray(config)) {
        throw new Error('MIHOMO_CONFIG must be a YAML object');
    }

    const names = getProxyNames(config);
    const runtime = { ...config };
    runtime['mixed-port'] = httpPort;
    runtime['allow-lan'] = false;
    runtime['external-controller'] = controller;
    runtime.mode = 'rule';
    runtime['log-level'] = runtime['log-level'] || 'warning';

    const existingDns = runtime.dns && typeof runtime.dns === 'object'
        ? runtime.dns
        : {};
    runtime.dns = {
        ...existingDns,
        enable: true,
        ipv6: false,
        'enhanced-mode': existingDns['enhanced-mode'] || 'redir-host',
        nameserver: Array.isArray(existingDns.nameserver) && existingDns.nameserver.length > 0
            ? existingDns.nameserver
            : ['1.1.1.1', '8.8.8.8']
    };

    const groups = Array.isArray(runtime['proxy-groups'])
        ? runtime['proxy-groups'].filter(group => group && group.name !== groupName)
        : [];
    groups.push({
        name: groupName,
        type: 'select',
        proxies: names
    });
    runtime['proxy-groups'] = groups;
    runtime.rules = [`MATCH,${groupName}`];

    return { config: runtime, proxyNames: names };
}

function requestJson({ method, host, port, pathname, body, secret, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS }) {
    return new Promise((resolve, reject) => {
        const payload = body === undefined ? null : JSON.stringify(body);
        const request = http.request({
            host,
            port,
            method,
            path: pathname,
            timeout: timeoutMs,
            headers: {
                ...(payload ? {
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(payload)
                } : {}),
                ...(secret ? { Authorization: `Bearer ${secret}` } : {})
            }
        }, response => {
            let responseBody = '';
            response.setEncoding('utf8');
            response.on('data', chunk => { responseBody += chunk; });
            response.on('end', () => {
                let data = null;
                try {
                    data = responseBody ? JSON.parse(responseBody) : null;
                } catch (error) {
                    reject(new Error(`Mihomo API returned invalid JSON (${response.statusCode})`));
                    return;
                }
                if (response.statusCode < 200 || response.statusCode >= 300) {
                    reject(new Error(`Mihomo API HTTP ${response.statusCode}`));
                    return;
                }
                resolve(data);
            });
        });
        request.on('timeout', () => request.destroy(new Error('Mihomo API request timed out')));
        request.on('error', reject);
        if (payload) request.write(payload);
        request.end();
    });
}

function parseController(controller) {
    const separator = controller.lastIndexOf(':');
    return {
        host: controller.slice(0, separator),
        port: Number(controller.slice(separator + 1))
    };
}

class MihomoController {
    constructor({
        rawConfig = process.env.MIHOMO_CONFIG,
        binaryPath = process.env.MIHOMO_BINARY_PATH || 'mihomo',
        groupName = process.env.MIHOMO_PROXY_GROUP || 'KATABUMP',
        httpPort = positiveInteger(process.env.MIHOMO_HTTP_PORT, DEFAULT_HTTP_PORT),
        controller = process.env.MIHOMO_CONTROLLER || DEFAULT_CONTROLLER,
        startupTimeoutMs = positiveInteger(process.env.MIHOMO_STARTUP_TIMEOUT_MS, DEFAULT_STARTUP_TIMEOUT_MS),
        logger = console
    } = {}) {
        this.rawConfig = typeof rawConfig === 'string' ? rawConfig.trim() : '';
        this.binaryPath = binaryPath;
        this.groupName = groupName;
        this.httpPort = httpPort;
        this.controller = normalizeController(controller);
        this.startupTimeoutMs = startupTimeoutMs;
        this.logger = logger;
        this.process = null;
        this.configPath = null;
        this.stateDir = null;
        this.secret = '';
        this.proxyNames = [];
    }

    get enabled() {
        return Boolean(this.rawConfig);
    }

    get proxyUrl() {
        return `http://127.0.0.1:${this.httpPort}`;
    }

    async start() {
        if (!this.enabled) return [];

        const runtime = buildRuntimeConfig(this.rawConfig, {
            groupName: this.groupName,
            httpPort: this.httpPort,
            controller: this.controller
        });
        this.proxyNames = runtime.proxyNames;

        let parsed;
        try {
            parsed = parseMihomoConfig(this.rawConfig);
        } catch {
            parsed = null;
        }
        this.secret = parsed && typeof parsed.secret === 'string' ? parsed.secret : '';

        const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'katabump-mihomo-'));
        this.stateDir = tempRoot;
        this.configPath = path.join(tempRoot, 'config.yaml');
        fs.writeFileSync(this.configPath, stringify(runtime.config), { encoding: 'utf8', mode: 0o600 });

        this.process = spawn(this.binaryPath, [
            '-f', this.configPath,
            '-d', this.stateDir,
            '-ext-ctl', this.controller
        ], {
            stdio: 'ignore',
            detached: true,
            shell: false
        });
        let spawnError = null;
        this.process.once('error', error => { spawnError = error; });
        this.process.unref();

        try {
            await this.waitUntilReady(() => spawnError);
            const group = await this.getGroup();
            const available = Array.isArray(group && group.all) ? group.all : [];
            const candidates = this.proxyNames.filter(name => available.includes(name));
            if (candidates.length === 0) {
                throw new Error(`Mihomo group ${this.groupName} has no selectable proxies`);
            }
            this.logger.log(`[mihomo] 已启动，节点 ${candidates.length} 个，本地 HTTP 端口 ${this.httpPort}`);
            return candidates;
        } catch (error) {
            await this.stop();
            throw error;
        }
    }

    async waitUntilReady(getSpawnError = () => null) {
        const deadline = Date.now() + this.startupTimeoutMs;
        let lastError = null;
        while (Date.now() < deadline) {
            const spawnError = getSpawnError();
            if (spawnError) {
                throw new Error(`Unable to start Mihomo: ${spawnError.message}`);
            }
            if (this.process && this.process.exitCode !== null) {
                throw new Error(`Mihomo exited during startup (code ${this.process.exitCode})`);
            }
            try {
                await this.apiRequest('GET', '/version');
                return;
            } catch (error) {
                lastError = error;
                await new Promise(resolve => setTimeout(resolve, 250));
            }
        }
        throw new Error(`Mihomo did not become ready: ${lastError ? lastError.message : 'timeout'}`);
    }

    apiRequest(method, pathname, body) {
        const { host, port } = parseController(this.controller);
        return requestJson({
            method,
            host,
            port,
            pathname,
            body,
            secret: this.secret
        });
    }

    getGroup() {
        return this.apiRequest('GET', `/proxies/${encodeURIComponent(this.groupName)}`);
    }

    async select(name) {
        if (!this.proxyNames.includes(name)) {
            throw new Error(`Unknown Mihomo proxy: ${name}`);
        }
        await this.apiRequest('PUT', `/proxies/${encodeURIComponent(this.groupName)}`, { name });
    }

    async stop() {
        const processHandle = this.process;
        if (processHandle && processHandle.exitCode === null) {
            try {
                process.kill(-processHandle.pid, 'SIGTERM');
            } catch {
                try { processHandle.kill('SIGTERM'); } catch { }
            }
            await new Promise(resolve => {
                if (processHandle.exitCode !== null) {
                    resolve();
                    return;
                }
                const timer = setTimeout(resolve, 2_000);
                processHandle.once('exit', () => {
                    clearTimeout(timer);
                    resolve();
                });
            });
        }
        this.process = null;
        if (this.stateDir) {
            try { fs.rmSync(this.stateDir, { recursive: true, force: true }); } catch { }
        }
        this.configPath = null;
        this.stateDir = null;
    }
}

module.exports = {
    MihomoController,
    buildRuntimeConfig,
    getProxyNames,
    normalizeController
};
