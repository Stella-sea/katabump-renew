const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const crypto = require('crypto');
const axios = require('axios');
const FormData = require('form-data');
const {
    normalizeTimeoutMinutes,
    runChildWithTimeout,
    DEFAULT_GRACEFUL_TERMINATION_MS
} = require('./lib/runtime_helpers');
const { sendTelegramNotification } = require('./lib/telegram');
const { MihomoController } = require('./lib/mihomo');

const ACTION_TIMEOUT_MINUTES = normalizeTimeoutMinutes(process.env.ACTION_TIMEOUT_MINUTES);
const ACTION_TIMEOUT_MS = ACTION_TIMEOUT_MINUTES * 60 * 1000;
const TG_BOT_TOKEN = process.env.TG_BOT_TOKEN;
const TG_CHAT_ID = process.env.TG_CHAT_ID;
const DASHBOARD_URL = 'https://dashboard.katabump.com/';

function parsePositiveNumber(value, fallback) {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const PROXY_COOLDOWN_HOURS = parsePositiveNumber(
    process.env.PROXY_COOLDOWN_HOURS,
    26
);
const CONFIGURED_MAX_PROXY_SWITCHES = parsePositiveNumber(
    process.env.MAX_PROXY_SWITCHES,
    null
);
// --- 退出码（与 action_renew.js 完全一致） ---
const EXIT_CODE = {
    SUCCESS: 0,
    FATAL: 1,
    PROXY_RETRY: 42,
    RENEW_CAPTCHA_FAILED: 43,
    NOT_READY: 3,
    ALREADY_RENEWED: 4,
    LOGIN_FAILED: 5,
    NO_PROXY_AVAILABLE: 6 // 全部代理冷却，暂无可用代理
};

// --- 只有明确成功/不可重试状态才停止轮换 ---
const NON_RETRYABLE = new Set([
    EXIT_CODE.SUCCESS,
    EXIT_CODE.NOT_READY,
    EXIT_CODE.ALREADY_RENEWED,
    EXIT_CODE.LOGIN_FAILED,
    EXIT_CODE.RENEW_CAPTCHA_FAILED
]);

const CONFIG = {
    MAX_PROXY_SWITCHES: CONFIGURED_MAX_PROXY_SWITCHES,
    COOLDOWN_FILE: path.join(process.cwd(), 'proxy-cooldown.json'),
    COOLDOWN_HOURS: PROXY_COOLDOWN_HOURS,
    PROXIES_FILE: path.join(process.cwd(), 'proxies.txt')
};

function getMaxProxyAttempts(validProxyCount, configuredLimit = CONFIG.MAX_PROXY_SWITCHES) {
    if (validProxyCount <= 0) return 0;
    const configuredMax = configuredLimit || validProxyCount;
    return Math.min(validProxyCount, Math.max(1, Math.floor(configuredMax)));
}

function createAttemptResultFile(attempt) {
    const nonce = crypto.randomBytes(8).toString('hex');
    return path.join(os.tmpdir(), `katabump-action-result-${process.pid}-${attempt}-${nonce}.json`);
}

function readActionResult(resultFile) {
    if (!resultFile) return null;
    try {
        if (!fs.existsSync(resultFile)) return null;
        const parsed = JSON.parse(fs.readFileSync(resultFile, 'utf-8'));
        return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (error) {
        console.error('[proxy-runner] 本次代理结果文件读取失败:', error.message);
        return null;
    } finally {
        try { fs.unlinkSync(resultFile); } catch (error) { }
    }
}

function actionStatusFromCode(code) {
    switch (code) {
        case EXIT_CODE.SUCCESS: return 'success';
        case EXIT_CODE.NOT_READY: return 'not_ready';
        case EXIT_CODE.ALREADY_RENEWED: return 'already_renewed';
        case EXIT_CODE.LOGIN_FAILED: return 'login_failed';
        case EXIT_CODE.RENEW_CAPTCHA_FAILED: return 'captcha_required';
        case EXIT_CODE.PROXY_RETRY: return 'proxy_retry';
        default: return 'error';
    }
}

function normalizeFinalCode(code) {
    return code === EXIT_CODE.NOT_READY || code === EXIT_CODE.ALREADY_RENEWED
        ? EXIT_CODE.SUCCESS
        : code;
}

function isRealProxyNetworkFailure(attempt) {
    return Boolean(
        attempt &&
        attempt.proxy !== 'direct' &&
        attempt.code === EXIT_CODE.PROXY_RETRY &&
        attempt.status === 'proxy_retry'
    );
}

function makeAttemptRecord(attempt, parsed, childResult) {
    const actionResult = childResult.actionResult || {};
    const code = Number.isInteger(actionResult.exitCode) ? actionResult.exitCode : childResult.code;
    return {
        attempt,
        proxy: parsed ? candidateId(parsed) : 'direct',
        code,
        status: actionResult.status || (code === EXIT_CODE.PROXY_RETRY ? 'error' : actionStatusFromCode(code)),
        message: actionResult.message || childResult.error?.message || (childResult.timedOut ? 'action_renew.js timed out' : ''),
        screenshotPath: actionResult.screenshotPath || null,
        htmlPath: actionResult.htmlPath || null,
        accounts: Array.isArray(actionResult.accounts) ? actionResult.accounts : [],
        timedOut: childResult.timedOut === true
    };
}

function buildFinalSummary(finalCode, finalResult, attempts, maxAttempts = attempts.length) {
    const lastAttempt = attempts.length > 0 ? attempts[attempts.length - 1] : null;
    const actionResult = finalResult || lastAttempt || {};
    const proxyAttempts = new Set(
        attempts
            .filter(attempt => attempt.proxy !== 'direct')
            .map(attempt => attempt.proxy)
    ).size;
    const proxyChallengeFailed = attempts.some(
        attempt => attempt.proxy !== 'direct' && attempt.status === 'login_captcha_required'
    );
    const proxyNetworkFailed = attempts.some(
        attempt => attempt.proxy !== 'direct' && attempt.status === 'proxy_retry'
    );
    let status = actionResult.status || actionStatusFromCode(finalCode);
    if (finalCode === EXIT_CODE.NO_PROXY_AVAILABLE) status = 'no_proxy_available';
    if (finalCode === EXIT_CODE.FATAL && attempts.length > 0 && attempts.every(isRealProxyNetworkFailure)) {
        status = 'proxy_exhausted';
    }

    const accounts = Array.isArray(actionResult.accounts) ? actionResult.accounts : [];
    const counts = {
        success: accounts.filter(account => ['success', 'already_renewed'].includes(account.status)).length,
        notReady: accounts.filter(account => account.status === 'not_ready').length,
        failed: accounts.filter(account => !['success', 'not_ready', 'already_renewed'].includes(account.status)).length
    };
    if (counts.success === 0 && counts.notReady === 0 && counts.failed === 0 && accounts.length === 0) {
        counts.failed = 0;
    }

    return {
        exitCode: finalCode,
        status,
        message: actionResult.message || '',
        screenshotPath: actionResult.screenshotPath || (lastAttempt && lastAttempt.screenshotPath) || null,
        htmlPath: actionResult.htmlPath || (lastAttempt && lastAttempt.htmlPath) || null,
        attempts,
        maxAttempts,
        proxyAttempts,
        totalAttempts: attempts.length,
        directFallback: attempts.some(attempt => attempt.proxy === 'direct') && proxyAttempts > 0,
        accounts,
        counts,
        proxyFailureType: proxyChallengeFailed
            ? 'turnstile_challenge'
            : proxyNetworkFailed
                ? 'proxy_network'
                : null
    };
}

function formatFinalNotification(summary) {
    const titles = {
        success: '✅ KataBump 自动续期完成',
        not_ready: '⏳ KataBump 本轮暂不可续期',
        already_renewed: 'ℹ️ KataBump 已续期或无需重复续期',
        login_captcha_required: '⚠️ KataBump 登录需要人工验证',
        captcha_required: '⚠️ KataBump 续期验证码阻断',
        login_failed: '❌ KataBump 登录失败',
        no_proxy_available: '❌ KataBump 无可用代理',
        proxy_exhausted: '❌ KataBump 代理已耗尽',
        proxy_retry: '❌ KataBump 代理重试失败',
        error: '❌ KataBump 自动续期失败'
    };
    const lines = [
        titles[summary.status] || titles.error,
        '',
        `代理尝试：${summary.proxyAttempts}/${summary.maxAttempts}`
    ];
    if (summary.directFallback) {
        lines.push('运行模式：代理失败后直连兜底');
    } else if (summary.proxyAttempts === 0 && summary.totalAttempts > 0) {
        lines.push('运行模式：直连');
    }
    if (summary.proxyFailureType === 'turnstile_challenge') {
        lines.push('代理阶段：Cloudflare Turnstile 挑战失败');
    } else if (summary.proxyFailureType === 'proxy_network') {
        lines.push('代理阶段：代理网络故障');
    }
    if (summary.accounts.length > 0) {
        lines.push(`账号总数：${summary.accounts.length}`);
        lines.push(`成功：${summary.counts.success}`);
        lines.push(`暂不可续期：${summary.counts.notReady}`);
        lines.push(`失败：${summary.counts.failed}`);
    }
    lines.push(`最终状态：${summary.status}`);
    if (summary.message) lines.push(`原因：${summary.message}`);
    if (summary.status === 'login_captcha_required' || summary.status === 'captcha_required') {
        lines.push(`请打开 ${DASHBOARD_URL} 进行人工验证。`);
    }
    return lines.join('\n');
}

async function sendFinalTelegram(summary) {
    const message = formatFinalNotification(summary);
    console.log('[proxy-runner] 发送最终 Telegram 通知');
    try {
        const result = await sendTelegramNotification({
            axios,
            FormData,
            fs,
            token: TG_BOT_TOKEN,
            chatId: TG_CHAT_ID,
            message,
            imagePath: summary.screenshotPath,
            logger: console
        });
        if (result.skipped) console.log('[proxy-runner] Telegram 未配置，跳过最终通知');
        return result;
    } catch (error) {
        console.error('[proxy-runner] 最终 Telegram 通知失败:', error.message);
        return { skipped: false, textSent: false, imageSent: false };
    }
}

async function finalizeWorkflow(finalCode, finalResult, attempts, maxAttempts) {
    const summary = buildFinalSummary(finalCode, finalResult, attempts, maxAttempts);
    if (summary.status === 'login_captcha_required' || summary.status === 'captcha_required') {
        console.warn(`[proxy-runner] 需要人工验证，请打开 ${DASHBOARD_URL}`);
    }
    await sendFinalTelegram(summary);
    return finalCode;
}

// ============================================================
//  冷却管理
// ============================================================
function loadCooldowns() {
    try {
        if (!fs.existsSync(CONFIG.COOLDOWN_FILE)) return {};
        const raw = fs.readFileSync(CONFIG.COOLDOWN_FILE, 'utf-8');
        return JSON.parse(raw);
    } catch (e) {
        console.log('[proxy-runner] 冷却文件读取失败，视为无冷却:', e.message);
        return {};
    }
}

function saveCooldowns(cooldowns) {
    try {
        fs.writeFileSync(CONFIG.COOLDOWN_FILE, JSON.stringify(cooldowns, null, 2), 'utf-8');
    } catch (e) {
        console.error('[proxy-runner] 保存冷却文件失败:', e.message);
    }
}

function addCooldown(cooldowns, proxyKey, reason) {
    const until = calculateCooldownUntil();
    cooldowns[proxyKey] = { until, reason };
    saveCooldowns(cooldowns);
    console.log(`[proxy-runner] 代理 ${proxyKey} 冷却至 ${new Date(until * 1000).toISOString()}，原因: ${reason}`);
}

function calculateCooldownUntil(nowSeconds = Math.floor(Date.now() / 1000)) {
    return nowSeconds + Math.round(CONFIG.COOLDOWN_HOURS * 3600);
}

function removeExpiredCooldowns(cooldowns) {
    const now = Math.floor(Date.now() / 1000);
    let removed = 0;
    for (const key of Object.keys(cooldowns)) {
        if (cooldowns[key].until <= now) {
            delete cooldowns[key];
            removed++;
        }
    }
    if (removed > 0) {
        saveCooldowns(cooldowns);
        console.log(`[proxy-runner] 已清理 ${removed} 条过期冷却`);
    }
}

// ============================================================
//  代理解析（唯一真相源）
// ============================================================
function parseProxyLine(line, lineNumber) {
    const trimmed = (line || '').trim();
    if (!trimmed || trimmed.startsWith('#')) return { valid: false, reason: 'empty_or_comment', lineNumber };

    const isValidPort = (s) => /^[0-9]+$/.test(s) && s.length > 0 && s.length <= 5 && Number(s) >= 1 && Number(s) <= 65535;
    const isValidHost = (s) => (
        typeof s === 'string' &&
        s.length > 0 &&
        !/[\s/\\?#@\u0000-\u001f\u007f]/.test(s)
    );

    // Format 1: http://USER:PASSWORD@HOST:PORT
    if (trimmed.startsWith('http://')) {
        let parsedUrl;
        try {
            parsedUrl = new URL(trimmed);
        } catch {
            return { valid: false, reason: 'invalid_url_format', lineNumber };
        }

        // URL format is exactly http://USERNAME:PASSWORD@HOST:PORT.
        // URL accepts paths, queries, and fragments, but none are part of the
        // frozen proxy input format. A trailing extra host field is rejected by
        // URL itself as an invalid port.
        const explicitPortMatch = trimmed.match(/:(\d+)\/?$/);
        const port = (explicitPortMatch && explicitPortMatch[1]) || parsedUrl.port;

        if (
            parsedUrl.protocol !== 'http:' ||
            !parsedUrl.hostname ||
            !port ||
            parsedUrl.pathname !== '/' ||
            parsedUrl.search ||
            parsedUrl.hash ||
            !parsedUrl.username ||
            !parsedUrl.password
        ) {
            return { valid: false, reason: 'invalid_url_format', lineNumber };
        }

        let username;
        let password;
        try {
            username = decodeURIComponent(parsedUrl.username);
            password = decodeURIComponent(parsedUrl.password);
        } catch {
            return { valid: false, reason: 'invalid_url_encoding', lineNumber };
        }

        if (!username || !password) {
            return { valid: false, reason: 'invalid_credentials', lineNumber };
        }
        if (!isValidHost(parsedUrl.hostname) || !isValidPort(port)) {
            return { valid: false, reason: 'invalid_url_format', lineNumber };
        }
        return { valid: true, ip: parsedUrl.hostname, port, username, password, lineNumber };
    }

    // Format 2: HOST:PORT or HOST:PORT:USER:PASSWORD (Webshare standard)
    const colonParts = trimmed.split(':');

    if (colonParts.length === 2) {
        const ip = colonParts[0];
        const port = colonParts[1];
        if (!ip) return { valid: false, reason: 'empty_ip', lineNumber };
        if (!isValidHost(ip)) return { valid: false, reason: 'invalid_host', lineNumber };
        if (!port) return { valid: false, reason: 'empty_port', lineNumber };
        if (!isValidPort(port)) return { valid: false, reason: `invalid_port:${port}`, lineNumber };
        return { valid: true, ip: ip.toLowerCase(), port, username: '', password: '', lineNumber };
    }

    if (colonParts.length >= 4) {
        const ip = colonParts[0];
        const port = colonParts[1];
        const username = colonParts[2] || '';
        const password = colonParts.slice(3).join(':') || '';
        if (!ip) return { valid: false, reason: 'empty_ip', lineNumber };
        if (!isValidHost(ip)) return { valid: false, reason: 'invalid_host', lineNumber };
        if (!port) return { valid: false, reason: 'empty_port', lineNumber };
        if (!isValidPort(port)) return { valid: false, reason: `invalid_port:${port}`, lineNumber };
        if (!username || !password) return { valid: false, reason: 'invalid_credentials', lineNumber };
        return { valid: true, ip: ip.toLowerCase(), port, username, password, lineNumber };
    }

    return { valid: false, reason: `invalid_field_count:${colonParts.length}`, lineNumber };
}

function buildHttpProxy(parsed) {
    if (!parsed || !parsed.valid || !parsed.ip || !parsed.port) return null;
    if ((parsed.username && !parsed.password) || (!parsed.username && parsed.password)) return null;
    if (/[\s/\\?#@\u0000-\u001f\u007f]/.test(parsed.ip)) return null;
    const encodedUser = parsed.username ? encodeURIComponent(parsed.username) : '';
    const encodedPass = parsed.password ? encodeURIComponent(parsed.password) : '';
    const auth = [encodedUser, encodedPass].filter(Boolean).join(':');
    const urlStr = auth
        ? `http://${auth}@${parsed.ip}:${parsed.port}`
        : `http://${parsed.ip}:${parsed.port}`;
    try {
        const u = new URL(urlStr);
        let decodedUser = '';
        let decodedPass = '';
        try {
            decodedUser = u.username ? decodeURIComponent(u.username) : '';
            decodedPass = u.password ? decodeURIComponent(u.password) : '';
        } catch {
            return null;
        }
        const effectivePort = u.port || (u.protocol === 'http:' ? '80' : '');
        if (
            u.protocol !== 'http:' ||
            u.hostname !== parsed.ip ||
            effectivePort !== String(parsed.port) ||
            Boolean(u.username) !== Boolean(parsed.username) ||
            Boolean(u.password) !== Boolean(parsed.password) ||
            decodedUser !== (parsed.username || '') ||
            decodedPass !== (parsed.password || '') ||
            u.pathname !== '/' && u.pathname !== ''
        ) {
            return null;
        }
    } catch {
        return null;
    }
    return urlStr;
}

function proxyKey(parsed) {
    return `${parsed.ip}:${parsed.port}`;
}

function buildChildEnv(parsed, baseEnv) {
    const env = { ...(baseEnv || process.env) };
    if (parsed === null) {
        delete env.HTTP_PROXY;
        delete env.HTTPS_PROXY;
        delete env.http_proxy;
        delete env.https_proxy;
        delete env.ALL_PROXY;
        delete env.all_proxy;
        return env;
    }
    const proxyUrl = buildHttpProxy(parsed);
    if (!proxyUrl) {
        return null;
    }
    env.HTTP_PROXY = proxyUrl;
    env.HTTPS_PROXY = proxyUrl;
    env.http_proxy = proxyUrl;
    env.https_proxy = proxyUrl;
    return env;
}

function candidateId(candidate) {
    if (!candidate) return 'direct';
    if (candidate.kind === 'mihomo') return `mihomo:${candidate.name}`;
    return safeProxyId(candidate.kind === 'webshare' ? candidate.parsed : candidate);
}

function candidateKey(candidate) {
    return candidate && candidate.kind === 'mihomo'
        ? `mihomo:${candidate.name}`
        : proxyKey(candidate.kind === 'webshare' ? candidate.parsed : candidate);
}

function maskProxyUrl(proxyUrl) {
    try {
        const u = new URL(proxyUrl);
        const port = u.port || (u.protocol === 'http:' ? '80' : '');
        if (u.username || u.password) {
            return `${u.protocol}//***:***@${u.hostname}:${port}`;
        }
        return proxyUrl;
    } catch {
        return '***';
    }
}

function emitGithubMask(proxyUrl, env = process.env, logger = console.log) {
    if (env.GITHUB_ACTIONS === 'true') {
        logger(`::add-mask::${proxyUrl}`);
    }
}

function safeProxyId(parsed) {
    if (!parsed || !parsed.valid) return 'invalid';
    return `${parsed.ip}:${parsed.port}`;
}

// ============================================================
//  代理选择
// ============================================================
function loadProxies() {
    if (!fs.existsSync(CONFIG.PROXIES_FILE)) {
        console.log('[proxy-runner] proxies.txt 不存在，直接运行（无代理）');
        return { configured: false, valid: [], invalidCount: 0 };
    }
    const raw = fs.readFileSync(CONFIG.PROXIES_FILE, 'utf-8');
    const lines = raw.split('\n');
    const nonEmptyLines = [];
    for (let origIdx = 0; origIdx < lines.length; origIdx++) {
        const trimmed = lines[origIdx].trim();
        if (trimmed && !trimmed.startsWith('#')) {
            nonEmptyLines.push({ trimmed, lineNumber: origIdx + 1 });
        }
    }
    const valid = [];
    const invalid = [];
    for (const { trimmed, lineNumber } of nonEmptyLines) {
        const parsed = parseProxyLine(trimmed, lineNumber);
        if (parsed.valid && buildHttpProxy(parsed)) {
            valid.push(parsed);
        } else {
            if (parsed.valid) parsed.reason = 'invalid_proxy_url';
            invalid.push(parsed);
        }
    }
    for (const p of invalid) {
        console.log(`[proxy-runner] 第 ${p.lineNumber} 行无效：${p.reason}`);
    }
    console.log(`[proxy-runner] proxies.txt 共 ${valid.length} 条有效代理`);
    return { configured: true, valid, invalidCount: invalid.length };
}

function selectRandomProxy(proxies, cooldowns) {
    const now = Math.floor(Date.now() / 1000);
    const available = [];
    for (const parsed of proxies) {
        const key = proxyKey(parsed);
        if (!cooldowns[key] || cooldowns[key].until <= now) {
            available.push(parsed);
        }
    }

    if (available.length === 0) {
        console.log('[proxy-runner] 无可选代理（全部冷却中），本轮停止，不清空冷却名单');
        return null;
    }

    const parsed = available[crypto.randomInt(available.length)];
    console.log(`[proxy-runner] 选择代理: ${safeProxyId(parsed)}`);
    return parsed;
}

function buildProxyCandidateQueue(proxies, cooldowns, attemptedProxyKeys = new Set()) {
    const now = Math.floor(Date.now() / 1000);
    const seen = new Set(attemptedProxyKeys);
    const candidates = [];

    for (const parsed of proxies) {
        const key = proxyKey(parsed);
        if (seen.has(key)) continue;
        if (cooldowns[key] && cooldowns[key].until > now) continue;
        seen.add(key);
        candidates.push(parsed);
    }

    // 只在本轮建队列时洗牌一次，之后按队列顺序遍历。
    for (let i = candidates.length - 1; i > 0; i--) {
        const j = crypto.randomInt(i + 1);
        [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
    }
    return candidates;
}

// ============================================================
//  运行子进程
// ============================================================
async function runActionRenew(candidate, attempt = 1, mihomo = null) {
    let parsed = candidate && candidate.kind === 'webshare' ? candidate.parsed : candidate;
    if (candidate && candidate.kind === 'mihomo') {
        try {
            await mihomo.select(candidate.name);
        } catch (error) {
            console.error(`[proxy-runner] Mihomo 节点切换失败（${candidateId(candidate)}）: ${error.message}`);
            return {
                code: EXIT_CODE.PROXY_RETRY,
                timedOut: false,
                actionResult: {
                    exitCode: EXIT_CODE.PROXY_RETRY,
                    status: 'proxy_retry',
                    message: `Mihomo node selection failed: ${error.message}`,
                    accounts: []
                }
            };
        }
        parsed = {
            valid: true,
            ip: '127.0.0.1',
            port: String(mihomo.httpPort),
            username: '',
            password: ''
        };
    }

    const env = buildChildEnv(parsed, process.env);
    if (!env) {
        console.error('[proxy-runner] 当前代理格式无效，不静默直连');
        return { code: EXIT_CODE.FATAL, timedOut: false, actionResult: null };
    }

    if (parsed === null) {
        console.log('[proxy-runner] 无代理模式，已清除 HTTP_PROXY / HTTPS_PROXY');
    } else {
        console.log(`[proxy-runner] 设置 HTTP_PROXY=${candidateId(candidate)}`);
        const proxyUrl = buildHttpProxy(parsed);
        console.log(`[proxy-runner] 代理地址: ${maskProxyUrl(proxyUrl)}`);
        emitGithubMask(proxyUrl);
    }

    const scriptPath = path.join(process.cwd(), 'action_renew.js');
    const resultFile = createAttemptResultFile(attempt);
    env.KATABUMP_MANAGED_BY_PROXY_RUNNER = '1';
    env.KATABUMP_RESULT_FILE = resultFile;
    console.log(`[proxy-runner] 启动 action_renew.js，超时=${ACTION_TIMEOUT_MINUTES} 分钟，SIGTERM 宽限=${Math.round(DEFAULT_GRACEFUL_TERMINATION_MS / 1000)} 秒...`);

    try {
        const proc = spawn('node', [scriptPath], {
            env,
            stdio: 'inherit',
            shell: false,
            detached: true
        });

        const result = await runChildWithTimeout(proc, {
            timeoutMs: ACTION_TIMEOUT_MS,
            gracefulMs: DEFAULT_GRACEFUL_TERMINATION_MS,
            logger: console.error
        });
        if (result.error) console.error('[proxy-runner] 启动或运行子进程失败:', result.error.message);
        return {
            code: result.code,
            timedOut: result.timedOut,
            actionResult: readActionResult(resultFile)
        };
    } catch (error) {
        try { fs.unlinkSync(resultFile); } catch (cleanupError) { }
        return { code: EXIT_CODE.FATAL, timedOut: false, actionResult: null, error };
    }
}

// ============================================================
//  主流程
// ============================================================
async function probeDirectConnectivity() {
    try {
        const response = await axios.head(DASHBOARD_URL, {
            proxy: false,
            signal: AbortSignal.timeout(10000),
            maxRedirects: 0,
            validateStatus: () => true
        });
        const reachable = response.status >= 200 && response.status < 400;
        return {
            reachable,
            message: reachable
                ? `直连可达（HTTP ${response.status}）`
                : `直连收到 HTTP ${response.status}`
        };
    } catch (error) {
        return {
            reachable: false,
            message: `直连失败（${error.code || '网络错误'}）`
        };
    }
}

async function runDirectFallback(attempts, mihomo, maxAttempts, actionRunner = runActionRenew) {
    const direct = await probeDirectConnectivity();
    if (!direct.reachable) {
        const message = `${direct.message}。本轮未续期，请打开 ${DASHBOARD_URL} 确认到期时间并手动处理。`;
        console.warn(`[proxy-runner] ${message}`);
        return finalizeWorkflow(EXIT_CODE.NO_PROXY_AVAILABLE, {
            status: 'no_proxy_available',
            message,
            accounts: []
        }, attempts, maxAttempts);
    }

    console.log(`[proxy-runner] ${direct.message}，开始执行直连兜底续期流程`);
    const attempt = attempts.length + 1;
    const directResult = await actionRunner(null, attempt, mihomo);
    const directRecord = makeAttemptRecord(attempt, null, directResult);
    attempts.push(directRecord);
    return finalizeWorkflow(
        normalizeFinalCode(directResult.code),
        directResult.actionResult || directRecord,
        attempts,
        maxAttempts
    );
}

async function runProxyWorkflow(attempts, mihomo = new MihomoController(), actionRunner = runActionRenew) {
    console.log(`[proxy-runner] 启动代理轮换控制器`);
    console.log(`[proxy-runner] 代理冷却 ${CONFIG.COOLDOWN_HOURS}h`);
    console.log(`[proxy-runner] 退出码映射: SUCCESS=0 FATAL=1 PROXY_RETRY=42 NOT_READY=3 ALREADY_RENEWED=4 LOGIN_FAILED=5 NO_PROXY_AVAILABLE=6 RENEW_CAPTCHA_FAILED=43`);

    const proxyResult = loadProxies();
    const proxies = proxyResult.valid;
    const cooldowns = loadCooldowns();
    removeExpiredCooldowns(cooldowns);
    let mihomoCandidates = [];
    if (mihomo.enabled) {
        try {
            const names = await mihomo.start();
            mihomoCandidates = names.map(name => ({ kind: 'mihomo', name }));
        } catch (error) {
            console.error('[proxy-runner] Mihomo 启动失败:', error.message);
            return finalizeWorkflow(EXIT_CODE.FATAL, {
                status: 'error',
                message: `Mihomo startup failed: ${error.message}`,
                accounts: []
            }, attempts, 0);
        }
    }

    const webshareCandidates = buildProxyCandidateQueue(proxies, cooldowns)
        .map(parsed => ({ kind: 'webshare', parsed }));
    const candidates = [
        ...mihomoCandidates
            .filter(candidate => !cooldowns[candidateKey(candidate)] || cooldowns[candidateKey(candidate)].until <= Math.floor(Date.now() / 1000)),
        ...webshareCandidates
    ];
    const maxAttempts = candidates.length > 0
        ? getMaxProxyAttempts(candidates.length)
        : 0;
    console.log(`[proxy-runner] Mihomo 候选 ${mihomoCandidates.length} 条，Webshare 候选 ${webshareCandidates.length} 条，本轮最多检查 ${maxAttempts} 条`);

    if (!proxyResult.configured && mihomoCandidates.length === 0) {
        const directResult = await actionRunner(null, 1, mihomo);
        const directRecord = makeAttemptRecord(1, null, directResult);
        attempts.push(directRecord);
        return finalizeWorkflow(
            normalizeFinalCode(directResult.code),
            directResult.actionResult || directRecord,
            attempts,
            maxAttempts
        );
    }

    if (proxyResult.configured && proxies.length === 0 && mihomoCandidates.length === 0) {
        console.log('[proxy-runner] proxies.txt 存在但无有效代理，检查直连兜底');
        return runDirectFallback(attempts, mihomo, maxAttempts, actionRunner);
    }

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        console.log(`\n[proxy-runner] ===== 代理尝试 ${attempt}/${maxAttempts} =====`);
        const selection = candidates[attempt - 1];
        const result = await actionRunner(selection, attempt, mihomo);
        const { code } = result;
        const attemptRecord = makeAttemptRecord(attempt, selection, result);
        attempts.push(attemptRecord);

        if (NON_RETRYABLE.has(code)) {
            // NOT_READY(3) 和 ALREADY_RENEWED(4) 是正常业务状态，归一为 0 避免 GitHub Actions 显示失败
            const normalizedCode = normalizeFinalCode(code);
            if (code !== normalizedCode) {
                console.log(`[proxy-runner] 业务状态码 ${code} 归一为 ${normalizedCode}（正常业务，非失败）`);
            }
            console.log(`[proxy-runner] 不可重试退出码 ${normalizedCode}，结束本轮`);
            return finalizeWorkflow(normalizedCode, result.actionResult || attemptRecord, attempts, maxAttempts);
        }

        if (isRealProxyNetworkFailure(attemptRecord)) {
            const key = candidateKey(selection);
            addCooldown(cooldowns, key, 'proxy_network_failure');
            continue;
        }

        return finalizeWorkflow(code, result.actionResult || attemptRecord, attempts, maxAttempts);
    }

    console.log('[proxy-runner] 没有可用代理，检查面板直连兜底');
    return runDirectFallback(attempts, mihomo, maxAttempts, actionRunner);
}

async function main() {
    const attempts = [];
    const mihomo = new MihomoController();
    try {
        return await runProxyWorkflow(attempts, mihomo);
    } catch (error) {
        console.error('[proxy-runner] 主流程异常:', error.message);
        return finalizeWorkflow(EXIT_CODE.FATAL, {
            status: 'error',
            message: error.message,
            accounts: []
        }, attempts, attempts.length);
    } finally {
        await mihomo.stop();
    }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
    main()
        .then((code) => process.exit(code))
        .catch((e) => {
            console.error(e);
            process.exit(EXIT_CODE.FATAL);
        });
}

module.exports = {
    parseProxyLine,
    buildHttpProxy,
    buildChildEnv,
    maskProxyUrl,
    emitGithubMask,
    loadProxies,
    selectRandomProxy,
    proxyKey,
    safeProxyId,
    parsePositiveNumber,
    normalizeFinalCode,
    isRealProxyNetworkFailure,
    runProxyWorkflow,
    getMaxProxyAttempts,
    buildProxyCandidateQueue,
    calculateCooldownUntil,
    loadCooldowns,
    runActionRenew,
    readActionResult,
    makeAttemptRecord,
    buildFinalSummary,
    formatFinalNotification,
    probeDirectConnectivity,
    runDirectFallback,
    normalizeTimeoutMinutes,
    runChildWithTimeout,
    ACTION_TIMEOUT_MINUTES,
    ACTION_TIMEOUT_MS,
    DEFAULT_GRACEFUL_TERMINATION_MS
};
