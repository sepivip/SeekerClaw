// SeekerClaw — cron.js
// Cron/scheduling system: one-shot reminders, recurring intervals, persistence.
// Depends on: config.js. Needs sendMessage injected from telegram.js.

const fs = require('fs');
const path = require('path');

const { workDir, log, localTimestamp, getOwnerId } = require('./config');
const { flattenForLog } = require('./log-safe');
const { redactSecrets } = require('./security');
const { buildCronRefusalNotice } = require('./refusal-notice');

// ============================================================================
// DEPENDENCY INJECTION
// ============================================================================

// sendMessage is defined in channel.js — injected after load via setSendMessage()
let _sendMessage = null;
// getOwnerChatId returns the channel-specific chat ID for the owner (DM channel on Discord)
let _getOwnerChatId = null;

function setSendMessage(fn) {
    if (fn != null && typeof fn !== 'function') {
        log(`[Cron] WARNING: setSendMessage called with ${typeof fn}, expected function`, 'WARN');
        return;
    }
    _sendMessage = fn || null;
}

function setGetOwnerChatId(fn) {
    _getOwnerChatId = fn || null;
}

// BAT-1705 A2′: the plain system send (channel.sendMessageSystem) used for a refusal
// notice, so the notice goes out as exactly one plain request whose confirmed
// message ID is proof of delivery. Falls back to _sendMessage when not injected.
let _sendSystemMessage = null;

function setSendSystemMessage(fn) {
    if (fn != null && typeof fn !== 'function') {
        log(`[Cron] WARNING: setSendSystemMessage called with ${typeof fn}, expected function`, 'WARN');
        return;
    }
    _sendSystemMessage = fn || null;
}

// runAgentTurn is defined in main.js — injected after load via setRunAgentTurn()
// Signature: async (message, jobId) => { text: string|null, refusal: object|null }
// (BAT-1705). A bare string|null (the pre-BAT-1705 shape) is still accepted.
let _runAgentTurn = null;

function setRunAgentTurn(fn) {
    if (fn != null && typeof fn !== 'function') {
        log(`[Cron] WARNING: setRunAgentTurn called with ${typeof fn}, expected function`, 'WARN');
        return;
    }
    _runAgentTurn = fn || null;
}

// ============================================================================
// REFUSAL STREAK (BAT-1705 A2′)
// ============================================================================
// A job whose agent turn the model keeps refusing notifies the owner ONCE per
// streak, not on every run. The streak lives here, keyed by job id, outside the
// throwaway `cron:<id>` conversation.
//  - activeRun holds a fresh opaque token while a run is being awaited; it is
//    cleared in that run's `finally` (finish, exception or soft timeout) and on
//    deletion. Every streak read-then-act and every mutation checks
//    `isLive()` (token equality) — including after an await — so a late result
//    or a late send acknowledgement from an expired run can never change state,
//    and a deleted job's continuation can never recreate it.
//  - A job is marked notified only on POSITIVE delivery evidence: the send
//    resolved to an object with a non-null messageId for the one-request notice.
//    Missing, rejected or uncertain acknowledgement leaves it eligible on a
//    LATER run (no immediate retry).
//  - The streak resets when a non-refused run completes (a legitimate silent
//    completion included) — after its delivery succeeded, never before.
const refusalStreaks = new Map(); // jobId → { notified: true }
const activeRun = new Map();      // jobId → run token

function _clearRefusalState(jobId) {
    refusalStreaks.delete(jobId);
    activeRun.delete(jobId);
}

/** The agent-turn result in its BAT-1705 shape; a legacy string|null is accepted. */
function _normalizeTurnResult(r) {
    if (r && typeof r === 'object') {
        return { text: typeof r.text === 'string' && r.text ? r.text : null, refusal: r.refusal || null };
    }
    return { text: typeof r === 'string' && r ? r : null, refusal: null };
}

/**
 * Deliver (or suppress) the refusal notice for one refused run. Returns true only
 * when delivery was confirmed by a message id. Never throws for a delivery failure
 * (no "task failed" follow-up send, which would be an immediate retry).
 */
async function _deliverRefusalNotice(job, refusal, isLive, onSendStart = () => {}) {
    if (!isLive()) {
        log(`[Cron] refusal after run expired, not sent job=${job.id}`, 'DEBUG');
        return false;
    }
    if (refusalStreaks.has(job.id)) {
        log(`[Cron] refusal notice suppressed (streak) job=${job.id}`, 'DEBUG');
        return false;
    }
    const send = _sendSystemMessage || _sendMessage;
    const ownerChatId = _getOwnerChatId ? _getOwnerChatId() : getOwnerId();
    if (!send || !ownerChatId) {
        log(`[Cron] WARNING: sendMessage or ownerChatId missing, cannot deliver refusal notice for job ${job.id}`, 'ERROR');
        throw new Error('sendMessage/ownerChatId not available for agentTurn delivery');
    }
    const text = buildCronRefusalNotice(
        { jobName: job.name, refusal, dispatchedTools: refusal.dispatchedTools || 0 },
        { redact: redactSecrets },
    );
    let res;
    try {
        onSendStart(); // the refusal notice now owns this run's owner-facing message
        res = await send(ownerChatId, text);
    } catch (e) {
        log(`[Cron] refusal notice delivery failed job=${job.id}`, 'DEBUG');
        return false;
    }
    if (res && typeof res === 'object' && res.messageId != null) {
        if (isLive()) refusalStreaks.set(job.id, { notified: true });
        log(`[Cron] refusal notice delivered job=${job.id}`, 'DEBUG');
        return true;
    }
    log(`[Cron] refusal notice delivery unconfirmed job=${job.id}`, 'DEBUG');
    return false;
}

// ============================================================================
// CONSTANTS
// ============================================================================

const CRON_STORE_PATH = path.join(workDir, 'cron', 'jobs.json');
const CRON_RUN_LOG_DIR = path.join(workDir, 'cron', 'runs');
const MAX_TIMEOUT_MS = 2147483647; // 2^31 - 1 (setTimeout max)
const MAX_CONCURRENT_RUNS = 1; // Default concurrent job limit (OpenClaw: configurable)
const JOB_TIMEOUT_MS = 60000; // 60s timeout per reminder execution
const AGENT_TURN_TIMEOUT_MS = 300000; // 5 min timeout for agentTurn (full AI turn with tools)
const MIN_AGENT_TURN_INTERVAL_MS = 15 * 60 * 1000; // 15 min minimum for recurring agentTurn jobs
const MAX_MISSED_JOBS_PER_RESTART = 5;   // Cap immediate catch-up on startup (OpenClaw parity: v2026.3.13)
const MISSED_JOB_STAGGER_MS = 5000;      // 5s delay between deferred missed jobs

// Transient error patterns — these errors are expected to resolve on retry (OpenClaw parity: v2026.3.13)
const TRANSIENT_ERROR_RE = /\b(429|529|503)\b|rate[_ ]limit|too many requests|tokens per day|overloaded|high demand|capacity exceeded|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|socket hang up|fetch failed|timed?\s*out/i;

// ============================================================================
// DURATION FORMATTING
// ============================================================================

function formatDuration(ms) {
    if (ms < 0) return 'overdue';
    const seconds = Math.floor(ms / 1000);
    const minutes = Math.floor(seconds / 60);
    const hours = Math.floor(minutes / 60);
    const days = Math.floor(hours / 24);

    if (days > 0) return `${days}d ${hours % 24}h`;
    if (hours > 0) return `${hours}h ${minutes % 60}m`;
    if (minutes > 0) return `${minutes}m`;
    return `${seconds}s`;
}

// ============================================================================
// CRON STORE (JSON file persistence with atomic writes)
// ============================================================================

function loadCronStore() {
    try {
        if (fs.existsSync(CRON_STORE_PATH)) {
            const store = JSON.parse(fs.readFileSync(CRON_STORE_PATH, 'utf8'));
            // Validate shape — corrupt/empty file should not crash
            if (!store || !Array.isArray(store.jobs)) {
                log(`[Cron] WARNING: jobs.json has invalid shape, resetting to empty store`, 'WARN');
                return { version: 1, jobs: [] };
            }
            // Migrate old jobs: add delivery object if missing
            let mutated = false;
            for (const job of store.jobs) {
                if (!job.delivery) {
                    job.delivery = { mode: 'announce' };
                    mutated = true;
                }
                // Migrate old "deliver" mode name to "announce"
                if (job.delivery.mode === 'deliver') {
                    job.delivery.mode = 'announce';
                    mutated = true;
                }
            }
            if (mutated) saveCronStore(store);
            return store;
        }
    } catch (e) {
        log(`Error loading cron store: ${e.message}`, 'ERROR');
    }
    return { version: 1, jobs: [] };
}

function saveCronStore(store) {
    try {
        const dir = path.dirname(CRON_STORE_PATH);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

        // Atomic write: write to temp, rename over original
        const tmpPath = CRON_STORE_PATH + '.tmp';
        fs.writeFileSync(tmpPath, JSON.stringify(store, null, 2), 'utf8');

        // Backup existing file
        try {
            if (fs.existsSync(CRON_STORE_PATH)) {
                fs.copyFileSync(CRON_STORE_PATH, CRON_STORE_PATH + '.bak');
            }
        } catch (e) { log(`[Cron] Backup before save failed: ${e.message}`, 'WARN'); }

        fs.renameSync(tmpPath, CRON_STORE_PATH);
    } catch (e) {
        log(`Error saving cron store: ${e.message}`, 'ERROR');
    }
}

// ============================================================================
// CRON RUN LOG (JSONL execution history)
// ============================================================================

function appendCronRunLog(jobId, entry) {
    try {
        if (!fs.existsSync(CRON_RUN_LOG_DIR)) {
            fs.mkdirSync(CRON_RUN_LOG_DIR, { recursive: true });
        }
        const logPath = path.join(CRON_RUN_LOG_DIR, `${jobId}.jsonl`);
        const line = JSON.stringify({ ts: Date.now(), jobId, ...entry }) + '\n';
        fs.appendFileSync(logPath, line, 'utf8');

        // Prune if too large (>500KB)
        try {
            const stat = fs.statSync(logPath);
            if (stat.size > 500 * 1024) {
                const lines = fs.readFileSync(logPath, 'utf8').trim().split('\n');
                const kept = lines.slice(-200); // Keep last 200 entries
                fs.writeFileSync(logPath, kept.join('\n') + '\n', 'utf8');
            }
        } catch (e) { log(`[Cron] Run log prune failed: ${e.message}`, 'WARN'); }
    } catch (e) {
        log(`Error writing run log: ${e.message}`, 'ERROR');
    }
}

// ============================================================================
// JOB ID GENERATION
// ============================================================================

function generateJobId() {
    return 'cron_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

// ============================================================================
// SCHEDULE COMPUTATION
// ============================================================================

function computeNextRunAtMs(schedule, nowMs) {
    // Guard: validate schedule object (OpenClaw parity — defensive against corrupt jobs)
    if (!schedule || typeof schedule !== 'object' || !schedule.kind) {
        return undefined;
    }

    switch (schedule.kind) {
        case 'at':
            // Guard: atMs must be a finite number
            if (typeof schedule.atMs !== 'number' || !isFinite(schedule.atMs)) return undefined;
            // One-shot: fire once at atMs, undefined if past
            return schedule.atMs > nowMs ? schedule.atMs : undefined;

        case 'every': {
            // Repeating interval with optional anchor
            const anchor = (typeof schedule.anchorMs === 'number' && isFinite(schedule.anchorMs)) ? schedule.anchorMs : 0;
            const interval = schedule.everyMs;
            // Guard: everyMs must be a positive finite number
            if (typeof interval !== 'number' || !isFinite(interval) || interval <= 0) return undefined;
            const elapsed = nowMs - anchor;
            // Fix 2 (BAT-21): Use floor+1 to always advance past current time.
            // Math.ceil can return the current second when nowMs lands exactly
            // on an interval boundary, causing immediate duplicate fires.
            const periods = Math.floor(elapsed / interval) + 1;
            return anchor + periods * interval;
        }

        default:
            return undefined;
    }
}

// ============================================================================
// PARSE NATURAL LANGUAGE TIME
// ============================================================================

function parseTimeExpression(timeStr) {
    const now = new Date();
    const lower = timeStr.toLowerCase().trim();

    // "in X minutes/hours/days/seconds"
    const inMatch = lower.match(/^in\s+(\d+)\s*(second|sec|minute|min|hour|hr|day|week)s?$/i);
    if (inMatch) {
        const amount = parseInt(inMatch[1], 10);
        const unit = inMatch[2].toLowerCase();
        const ms = {
            'second': 1000, 'sec': 1000,
            'minute': 60000, 'min': 60000,
            'hour': 3600000, 'hr': 3600000,
            'day': 86400000,
            'week': 604800000
        };
        return new Date(now.getTime() + amount * (ms[unit] || 60000));
    }

    // "every X minutes/hours" → returns { recurring: true, everyMs: ... }
    const everyMatch = lower.match(/^every\s+(\d+)\s*(second|sec|minute|min|hour|hr|day|week)s?$/i);
    if (everyMatch) {
        const amount = parseInt(everyMatch[1], 10);
        const unit = everyMatch[2].toLowerCase();
        const ms = {
            'second': 1000, 'sec': 1000,
            'minute': 60000, 'min': 60000,
            'hour': 3600000, 'hr': 3600000,
            'day': 86400000,
            'week': 604800000
        };
        const result = new Date(now.getTime() + amount * (ms[unit] || 60000));
        result._recurring = true;
        result._everyMs = amount * (ms[unit] || 60000);
        return result;
    }

    // "tomorrow at Xam/pm" or "tomorrow at HH:MM"
    const tomorrowMatch = lower.match(/^tomorrow\s+at\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i);
    if (tomorrowMatch) {
        let hours = parseInt(tomorrowMatch[1], 10);
        const minutes = parseInt(tomorrowMatch[2] || '0', 10);
        const ampm = tomorrowMatch[3]?.toLowerCase();
        if (ampm === 'pm' && hours < 12) hours += 12;
        if (ampm === 'am' && hours === 12) hours = 0;
        const tomorrow = new Date(now);
        tomorrow.setDate(tomorrow.getDate() + 1);
        tomorrow.setHours(hours, minutes, 0, 0);
        return tomorrow;
    }

    // "today at Xam/pm"
    const todayMatch = lower.match(/^today\s+at\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i);
    if (todayMatch) {
        let hours = parseInt(todayMatch[1], 10);
        const minutes = parseInt(todayMatch[2] || '0', 10);
        const ampm = todayMatch[3]?.toLowerCase();
        if (ampm === 'pm' && hours < 12) hours += 12;
        if (ampm === 'am' && hours === 12) hours = 0;
        const today = new Date(now);
        today.setHours(hours, minutes, 0, 0);
        return today;
    }

    // "at Xam/pm" (same day or next day if past)
    const atMatch = lower.match(/^at\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i);
    if (atMatch) {
        let hours = parseInt(atMatch[1], 10);
        const minutes = parseInt(atMatch[2] || '0', 10);
        const ampm = atMatch[3]?.toLowerCase();
        if (ampm === 'pm' && hours < 12) hours += 12;
        if (ampm === 'am' && hours === 12) hours = 0;
        const target = new Date(now);
        target.setHours(hours, minutes, 0, 0);
        if (target <= now) target.setDate(target.getDate() + 1);
        return target;
    }

    // ISO format or standard date-time "YYYY-MM-DD HH:MM"
    const isoMatch = lower.match(/^(\d{4}-\d{2}-\d{2})[\sT](\d{2}:\d{2})$/);
    if (isoMatch) {
        return new Date(`${isoMatch[1]}T${isoMatch[2]}:00`);
    }

    // Fallback: try native Date parsing
    const parsed = new Date(timeStr);
    if (!isNaN(parsed.getTime())) return parsed;

    return null;
}

// ============================================================================
// CRON SERVICE
// ============================================================================

const cronService = {
    store: null,
    timer: null,
    running: false,  // true while _runDueJobs is executing
    _started: false, // true after start(), false after stop()

    // Initialize and start the cron service
    start() {
        this.store = loadCronStore();
        // Recompute next runs and clear zombies
        this._recomputeNextRuns();
        // Cap and stagger missed jobs to avoid overwhelming the API on restart
        this._staggerMissedJobs();
        this._armTimer();
        this._started = true;
        log(`[Cron] Service started with ${this.store.jobs.length} jobs`, 'DEBUG');
    },

    // Stop the cron service
    stop() {
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        this.running = false;
        this._started = false;
    },

    // Error backoff schedule (exponential): 30s, 1min, 5min, 15min, 60min
    ERROR_BACKOFF_MS: [30000, 60000, 300000, 900000, 3600000],
    // Soft timeout for an agentTurn run (a property, like ERROR_BACKOFF_MS, so a test
    // can shorten it; BAT-1705 timeout / late-result pins).
    AGENT_TURN_TIMEOUT_MS,

    // Create a new job
    create(input) {
        if (!this.store) this.store = loadCronStore();

        const now = Date.now();
        const job = {
            id: generateJobId(),
            name: input.name || 'Unnamed job',
            description: input.description || '',
            enabled: true,
            deleteAfterRun: input.deleteAfterRun || false,
            createdAtMs: now,
            updatedAtMs: now,
            schedule: input.schedule, // { kind: 'at'|'every', atMs?, everyMs?, anchorMs? }
            payload: input.payload,   // { kind: 'reminder', message: '...' }
            delivery: { mode: 'announce' },
            state: {
                nextRunAtMs: undefined,
                lastRunAtMs: undefined,
                lastStatus: undefined,
                lastError: undefined,
                consecutiveErrors: 0,
            }
        };

        // Compute initial next run
        job.state.nextRunAtMs = computeNextRunAtMs(job.schedule, now);

        this.store.jobs.push(job);
        saveCronStore(this.store);
        this._armTimer();

        log(`[Cron] Created job ${job.id}: "${flattenForLog(job.name, 80)}" → next: ${job.state.nextRunAtMs ? localTimestamp(new Date(job.state.nextRunAtMs)) : 'never'}`, 'INFO');
        return job;
    },

    // Update an existing job
    update(id, patch) {
        if (!this.store) this.store = loadCronStore();
        const job = this.store.jobs.find(j => j.id === id);
        if (!job) return null;

        if (patch.name !== undefined) job.name = patch.name;
        if (patch.description !== undefined) job.description = patch.description;
        if (patch.enabled !== undefined) job.enabled = patch.enabled;
        if (patch.schedule !== undefined) job.schedule = patch.schedule;
        if (patch.payload !== undefined) job.payload = patch.payload;
        job.updatedAtMs = Date.now();

        // Recompute next run
        job.state.nextRunAtMs = job.enabled
            ? computeNextRunAtMs(job.schedule, Date.now())
            : undefined;

        saveCronStore(this.store);
        this._armTimer();
        return job;
    },

    // Remove a job
    remove(id) {
        if (!this.store) this.store = loadCronStore();
        const idx = this.store.jobs.findIndex(j => j.id === id);
        if (idx === -1) return false;

        const removed = this.store.jobs.splice(idx, 1)[0];
        _clearRefusalState(id); // BAT-1705 A2′ §7
        saveCronStore(this.store);
        this._armTimer();
        log(`[Cron] Removed job ${id}: "${flattenForLog(removed.name, 80)}"`, 'INFO');
        return true;
    },

    // List jobs
    list(opts = {}) {
        if (!this.store) this.store = loadCronStore();
        let jobs = this.store.jobs;
        if (!opts.includeDisabled) {
            jobs = jobs.filter(j => j.enabled);
        }
        return jobs.sort((a, b) => (a.state.nextRunAtMs || Infinity) - (b.state.nextRunAtMs || Infinity));
    },

    // Get service status
    status() {
        if (!this.store) this.store = loadCronStore();
        const enabledJobs = this.store.jobs.filter(j => j.enabled);
        const nextJob = enabledJobs
            .filter(j => j.state.nextRunAtMs)
            .sort((a, b) => a.state.nextRunAtMs - b.state.nextRunAtMs)[0];

        return {
            running: this._started,
            totalJobs: this.store.jobs.length,
            enabledJobs: enabledJobs.length,
            nextWakeAtMs: nextJob?.state.nextRunAtMs || null,
            nextWakeIn: nextJob?.state.nextRunAtMs
                ? formatDuration(nextJob.state.nextRunAtMs - Date.now())
                : null,
        };
    },

    // --- Internal Methods ---

    _recomputeNextRuns(opts) {
        const recomputeExpired = opts?.recomputeExpired || false;
        const now = Date.now();

        for (const job of this.store.jobs) {
            // Fix 4 (BAT-21): On restart, clear ALL runningAtMs markers.
            // Nothing can actually be running after a process restart.
            if (job.state.runningAtMs) {
                log(`[Cron] Clearing interrupted job marker: ${job.id}`, 'DEBUG');
                job.state.runningAtMs = undefined;
            }

            if (!job.enabled) {
                job.state.nextRunAtMs = undefined;
                continue;
            }

            // Fix 1 (BAT-21): Any truthy lastStatus means the job already
            // reached a terminal state (ok, error, skipped). Don't re-fire
            // one-shot jobs on restart — they ran or were handled already.
            if (job.schedule.kind === 'at' && job.state.lastStatus) {
                job.enabled = false;
                job.state.nextRunAtMs = undefined;
                continue;
            }

            // Fix 1 (BAT-21): One-shot 'at' jobs whose time has passed but
            // never ran — mark as skipped so they don't re-fire on next restart.
            if (job.schedule.kind === 'at') {
                const nextRun = computeNextRunAtMs(job.schedule, now);
                if (!nextRun && !job.state.lastStatus) {
                    log(`[Cron] Skipping missed one-shot job: ${job.id} "${flattenForLog(job.name, 80)}"`, 'DEBUG');
                    job.enabled = false;
                    job.state.lastStatus = 'skipped';
                    job.state.nextRunAtMs = undefined;
                    continue;
                }
                job.state.nextRunAtMs = nextRun;
                continue;
            }

            // Recurring jobs: handle missing vs expired nextRunAtMs
            if (!job.state.nextRunAtMs || !isFinite(job.state.nextRunAtMs)) {
                // Missing or invalid — always repair
                job.state.nextRunAtMs = computeNextRunAtMs(job.schedule, now);
            } else if (recomputeExpired && now >= job.state.nextRunAtMs && !job.state.runningAtMs) {
                // OpenClaw parity (v2026.3.13): Only advance expired nextRunAtMs
                // when the slot was already executed, preventing silent skips (#13992).
                const lastRun = job.state.lastRunAtMs;
                const alreadyExecutedSlot = typeof lastRun === 'number' && isFinite(lastRun) && lastRun >= job.state.nextRunAtMs;
                if (alreadyExecutedSlot) {
                    job.state.nextRunAtMs = computeNextRunAtMs(job.schedule, now);
                }
                // else: preserve past-due value so the job can still run
            }
        }

        saveCronStore(this.store);
    },

    // OpenClaw parity (v2026.3.13): Cap and stagger missed jobs on startup
    // to prevent overwhelming the API when many jobs are overdue after a long restart.
    _staggerMissedJobs() {
        const now = Date.now();
        const dueJobs = this.store.jobs.filter(j =>
            j.enabled &&
            j.state.nextRunAtMs &&
            j.state.nextRunAtMs <= now
        ).sort((a, b) => a.state.nextRunAtMs - b.state.nextRunAtMs);

        if (dueJobs.length <= MAX_MISSED_JOBS_PER_RESTART) return;

        // First MAX_MISSED_JOBS_PER_RESTART run immediately (already due),
        // stagger the rest by MISSED_JOB_STAGGER_MS intervals
        const deferred = dueJobs.slice(MAX_MISSED_JOBS_PER_RESTART);
        let offset = MISSED_JOB_STAGGER_MS;
        for (const job of deferred) {
            job.state.nextRunAtMs = now + offset;
            offset += MISSED_JOB_STAGGER_MS;
        }

        log(`[Cron] Startup: ${dueJobs.length} missed jobs — running ${MAX_MISSED_JOBS_PER_RESTART} immediately, staggering ${deferred.length} by ${MISSED_JOB_STAGGER_MS}ms`, 'INFO');
        saveCronStore(this.store);
    },

    _armTimer() {
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }

        if (!this.store) return;

        // Find earliest next run
        let earliest = Infinity;
        for (const job of this.store.jobs) {
            if (job.enabled && job.state.nextRunAtMs && job.state.nextRunAtMs < earliest) {
                earliest = job.state.nextRunAtMs;
            }
        }

        if (earliest === Infinity) return;

        const delay = Math.max(0, Math.min(earliest - Date.now(), MAX_TIMEOUT_MS));
        this.timer = setTimeout(() => this._onTimer(), delay);
        if (this.timer.unref) this.timer.unref(); // Don't keep process alive
    },

    async _onTimer() {
        if (this.running) return; // Prevent concurrent execution
        this.running = true;

        try {
            if (!this.store) this.store = loadCronStore();
            await this._runDueJobs();
            // OpenClaw parity (v2026.3.13): recompute with recomputeExpired
            // to advance slots that were just executed, while preserving
            // past-due slots that haven't run yet
            this._recomputeNextRuns({ recomputeExpired: true });
        } catch (e) {
            log(`[Cron] Timer error: ${e.message}`, 'ERROR');
        } finally {
            this.running = false;
            // Re-arm after execution completes (OpenClaw parity: ensures
            // jobs that became due during execution are picked up promptly)
            this._armTimer();
        }
    },

    async _runDueJobs() {
        const now = Date.now();
        const dueJobs = this.store.jobs.filter(j =>
            j.enabled &&
            !j.state.runningAtMs &&
            j.state.nextRunAtMs &&
            j.state.nextRunAtMs <= now
        );

        if (dueJobs.length === 0) return;

        // Worker pool pattern (OpenClaw parity: maxConcurrentRuns)
        const concurrency = Math.max(1, MAX_CONCURRENT_RUNS);
        let cursor = 0;
        const worker = async () => {
            while (cursor < dueJobs.length) {
                const job = dueJobs[cursor++];
                await this._executeJob(job, now);
            }
        };
        const workers = Array.from({ length: Math.min(concurrency, dueJobs.length) }, () => worker());
        await Promise.all(workers);
    },

    async _executeJob(job, nowMs) {
        log(`[Cron] Executing job ${job.id}: "${flattenForLog(job.name, 80)}"`, 'DEBUG');
        job.state.runningAtMs = nowMs;
        // Fix 2 (BAT-21): Clear nextRunAtMs before execution to prevent
        // the job from being picked up as due again during async execution.
        job.state.nextRunAtMs = undefined;

        const startTime = Date.now();
        let status = 'ok';
        let error = null;
        let delivered = false;
        // BAT-1705: set once a refusal notice send has started, so a timeout that wins the
        // race does not ALSO send the generic "Scheduled task failed" message (CodeRabbit on #472).
        let refusalSendStarted = false;

        // Select timeout based on payload kind: agentTurn needs much longer (full AI turn with tools)
        // Use optional chaining — corrupted jobs.json could have null/missing payload
        const payloadKind = job.payload?.kind;
        const effectiveTimeout = payloadKind === 'agentTurn' ? this.AGENT_TURN_TIMEOUT_MS : JOB_TIMEOUT_MS;

        // Timeout race for job execution.
        // Note: OpenClaw uses AbortController-based job timeouts, but here we only
        // approximate that behavior by racing the execution against a timeout promise;
        // the underlying call is not actually cancelled, we just stop awaiting it.
        // BAT-1705 A2′: this run's identity. Live exactly while this run is awaited.
        const runToken = {};
        if (payloadKind === 'agentTurn') activeRun.set(job.id, runToken);
        const isLive = () => activeRun.get(job.id) === runToken;

        let timeoutId;
        const timeoutPromise = new Promise((_, reject) => {
            timeoutId = setTimeout(() => reject(new Error(`Job timed out after ${effectiveTimeout}ms`)), effectiveTimeout);
            if (timeoutId.unref) timeoutId.unref(); // Don't keep process alive
        });

        try {
            // Execute based on payload type
            if (payloadKind === 'reminder') {
                const ownerChatId = _getOwnerChatId ? _getOwnerChatId() : getOwnerId();
                const message = `⏰ **Reminder**\n\n${job.payload.message}\n\n_Set ${formatDuration(Date.now() - job.createdAtMs)} ago_`;
                // BAT-1784: no owner chat yet (no owner, or the owner's Discord DM not known yet):
                // record a failure instead of sending to nowhere and calling it delivered.
                if (!ownerChatId) {
                    log(`[Cron] WARNING: ownerChatId missing, cannot deliver reminder for job ${job.id}`, 'ERROR');
                    throw new Error('ownerChatId not available for reminder delivery');
                }
                if (_sendMessage) {
                    await Promise.race([_sendMessage(ownerChatId, message), timeoutPromise]);
                    delivered = true;
                } else {
                    log(`[Cron] WARNING: sendMessage not injected, cannot deliver reminder for job ${job.id}`, 'ERROR');
                    throw new Error('sendMessage not available');
                }
                log(`[Cron] Delivered reminder: ${job.id}`, 'DEBUG');
            } else if (payloadKind === 'agentTurn') {
                // BAT-326: Run a full AI turn with the cron message as prompt.
                // Uses isolated session (synthetic chatId) — bypasses chatQueues but still
                // contends for the global apiCallInFlight mutex in ai.js.
                if (!_runAgentTurn) {
                    throw new Error('runAgentTurn not available — agent turn runner not injected');
                }
                // Note: this is a soft timeout (Promise.race). The underlying chat() call
                // continues in the background if it exceeds the timeout. The apiCallInFlight
                // mutex prevents overlapping API calls. True cancellation would require
                // AbortController plumbing through chat().
                // The entire agentTurn+delivery is wrapped in one race so a hanging
                // Telegram send doesn't exceed the timeout either.
                await Promise.race([(async () => {
                    // { text, refusal }: text is the cleaned response, or null if
                    // SILENT_REPLY/HEARTBEAT_OK; refusal is set when the model declined
                    // or the provider filtered the reply (BAT-1705).
                    const result = _normalizeTurnResult(await _runAgentTurn(job.payload.message, job.id));
                    if (result.refusal) {
                        // The returned notice text is ignored: cron sends its own bounded,
                        // one-request notice, at most once per streak (A2′).
                        delivered = await _deliverRefusalNotice(job, result.refusal, isLive, () => { refusalSendStarted = true; });
                    } else if (result.text) {
                        const ownerChatId = _getOwnerChatId ? _getOwnerChatId() : getOwnerId();
                        if (_sendMessage && ownerChatId) {
                            const prefix = job.name ? `**[${job.name}]**\n\n` : '';
                            const sent = await _sendMessage(ownerChatId, prefix + result.text);
                            delivered = true; // unchanged meaning: the send call completed
                            // Reset only after the raced delivery is CONFIRMED (Codex 563398e8 pin 2;
                            // Codex connector on #472): the channel senders can resolve without a
                            // message id after a rejected send, so resolving proves nothing. An
                            // unconfirmed send (rarely, an uncertain but delivered Rich send) leaves
                            // the streak: a later refusal stays suppressed until the next confirmed
                            // delivery or silent completion. The owner was already told once.
                            if (isLive() && sent && typeof sent === 'object' && sent.messageId != null) refusalStreaks.delete(job.id);
                        } else {
                            log(`[Cron] WARNING: sendMessage or ownerChatId missing, cannot deliver agentTurn result for job ${job.id}`, 'ERROR');
                            throw new Error('sendMessage/ownerChatId not available for agentTurn delivery');
                        }
                    } else {
                        // SILENT_REPLY / HEARTBEAT_OK: turn ran successfully but nothing to report.
                        // Don't set delivered=true — no Telegram message was actually sent.
                        log(`[Cron] Agent turn ${job.id} completed with silent response (no delivery)`, 'DEBUG');
                        if (isLive()) refusalStreaks.delete(job.id); // a silent completion resets too
                    }
                })(), timeoutPromise]);
                if (delivered) {
                    log(`[Cron] Agent turn completed and delivered: ${job.id}`, 'DEBUG');
                }
            }
        } catch (e) {
            status = 'error';
            error = e.message;
            // For agentTurn failures, notify the owner so they know the scheduled task failed
            if (payloadKind === 'agentTurn' && _sendMessage && refusalSendStarted) {
                log(`[Cron] failure notice skipped: a refusal notice is already being sent job=${job.id}`, 'DEBUG');
            } else if (payloadKind === 'agentTurn' && _sendMessage) {
                const ownerChatId = _getOwnerChatId ? _getOwnerChatId() : getOwnerId();
                if (ownerChatId) {
                    _sendMessage(ownerChatId, `⚠️ Scheduled task "${job.name}" failed: ${e.message}`).catch(() => {});
                }
            }
        } finally {
            clearTimeout(timeoutId);
            // BAT-1705 A2′: the run is no longer awaited (finish, exception or soft
            // timeout) — any late continuation of it must not touch the streak.
            if (activeRun.get(job.id) === runToken) activeRun.delete(job.id);
        }

        const durationMs = Date.now() - startTime;

        // Update job state
        job.state.runningAtMs = undefined;
        job.state.lastRunAtMs = nowMs;
        job.state.lastStatus = status;
        job.state.lastError = error;
        job.state.lastDurationMs = durationMs;
        job.state.lastDelivered = delivered; // OpenClaw parity: track delivery

        // Log execution
        appendCronRunLog(job.id, {
            action: 'finished',
            status,
            error,
            delivered,
            durationMs,
            nextRunAtMs: undefined,
        });

        // Track consecutive errors for backoff
        if (status === 'error') {
            job.state.consecutiveErrors = (job.state.consecutiveErrors || 0) + 1;
            const transient = TRANSIENT_ERROR_RE.test(error || '');
            log(`[Cron] Job ${job.id} error #${job.state.consecutiveErrors} (${transient ? 'transient' : 'permanent'}): ${error}`, 'ERROR');
        } else {
            job.state.consecutiveErrors = 0;
        }

        // Handle post-execution
        if (job.schedule.kind === 'at') {
            // One-shot: disable after any terminal status (ok or error)
            job.enabled = false;
            job.state.nextRunAtMs = undefined;
            // Fix 3 (BAT-21): Only delete on success. Keep errored/skipped
            // jobs visible in state for debugging and user awareness.
            if (job.deleteAfterRun && status === 'ok') {
                const idx = this.store.jobs.indexOf(job);
                if (idx !== -1) this.store.jobs.splice(idx, 1);
                _clearRefusalState(job.id); // BAT-1705 A2′ §7
            }
        } else {
            // Recurring: compute next run with error backoff
            const normalNext = computeNextRunAtMs(job.schedule, Date.now());

            if (status === 'error' && job.state.consecutiveErrors > 0) {
                const backoffIdx = Math.min(job.state.consecutiveErrors - 1, this.ERROR_BACKOFF_MS.length - 1);
                const backoffNext = nowMs + this.ERROR_BACKOFF_MS[backoffIdx];
                job.state.nextRunAtMs = Math.max(normalNext, backoffNext);
                log(`[Cron] Job ${job.id} error #${job.state.consecutiveErrors}, backing off until ${localTimestamp(new Date(job.state.nextRunAtMs))}`, 'WARN');
            } else {
                job.state.nextRunAtMs = normalNext;
            }
        }
    },
};

// ============================================================================
// EXPORTS
// ============================================================================

module.exports = {
    // BAT-1705: read-only view of the refusal-streak state, for tests.
    _refusalStateForTest: () => ({ notified: [...refusalStreaks.keys()], active: [...activeRun.keys()] }),
    setSendMessage,
    setSendSystemMessage,
    setGetOwnerChatId,
    setRunAgentTurn,
    cronService,
    parseTimeExpression,
    formatDuration,
    MIN_AGENT_TURN_INTERVAL_MS,
};
