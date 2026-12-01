'use strict';
/**
 * Container healthcheck script for VirusMusicPro bot.
 * Works identically when the web dashboard is disabled, HTTP, or HTTPS.
 *
 * Reads the heartbeat file written periodically by src/index.js and verifies:
 *   1. Heartbeat file exists and is fresh (< 45s old -> event loop is alive)
 *   2. Discord client is ready (client.isReady())
 *   3. At least one Lavalink node is connected (manager.getActiveNode()?.state === 1)
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HEARTBEAT_FILE = process.env.HEALTHCHECK_FILE || path.join(os.tmpdir(), 'virusmusic-health.json');
const MAX_AGE_MS = Number(process.env.HEALTHCHECK_MAX_AGE_MS || 45000);

function createHeartbeatWriter({ client, filePath = HEARTBEAT_FILE, logger = null, errorRateLimitMs = 60000 } = {}) {
    let lastErrorLogAt = 0;

    return function writeHeartbeat() {
        try {
            const activeNode = client?.manager && typeof client.manager.getActiveNode === 'function'
                ? client.manager.getActiveNode()
                : null;
            const lavalinkReady = Boolean(activeNode && activeNode.state === 1);
            const payload = {
                ts: Date.now(),
                discordReady: Boolean(client && typeof client.isReady === 'function' && client.isReady()),
                lavalinkReady,
                dashboardReady: process.env.DASHBOARD_ENABLED !== 'true' || Boolean(client?.dashboard?.listening)
            };
            const tmpFile = `${filePath}.tmp.${process.pid}.${Date.now()}`;
            fs.writeFileSync(tmpFile, JSON.stringify(payload), 'utf8');
            fs.renameSync(tmpFile, filePath);
            return true;
        } catch (err) {
            const now = Date.now();
            if (logger && now - lastErrorLogAt >= errorRateLimitMs) {
                lastErrorLogAt = now;
                logger.error('Healthcheck', 'Failed to write heartbeat file', {
                    file: filePath,
                    err: err.message
                });
            }
            return false;
        }
    };
}

function checkHealth(filePath = HEARTBEAT_FILE, maxAgeMs = MAX_AGE_MS) {
    if (!fs.existsSync(filePath)) {
        return { ok: false, reason: 'Heartbeat file missing' };
    }
    try {
        const raw = fs.readFileSync(filePath, 'utf8');
        const data = JSON.parse(raw);
        if (!data || typeof data.ts !== 'number') {
            return { ok: false, reason: 'Invalid heartbeat payload' };
        }
        const ageMs = Date.now() - data.ts;
        if (ageMs > maxAgeMs) {
            return { ok: false, reason: `Heartbeat stale (${ageMs}ms > ${maxAgeMs}ms)` };
        }
        if (!data.discordReady) {
            return { ok: false, reason: 'Discord client not ready' };
        }
        if (!data.lavalinkReady) {
            return { ok: false, reason: 'No ready Lavalink node' };
        }
        if (data.dashboardReady === false) return {ok:false, reason:'Enabled HTTPS dashboard not listening'};
        return { ok: true, ageMs };
    } catch (err) {
        return { ok: false, reason: `Heartbeat read error: ${err.message}` };
    }
}

if (require.main === module) {
    const res = checkHealth();
    if (!res.ok) {
        console.error(`[Healthcheck] UNHEALTHY: ${res.reason}`);
        process.exit(1);
    }
    process.exit(0);
}

module.exports = { checkHealth, createHeartbeatWriter, HEARTBEAT_FILE };
