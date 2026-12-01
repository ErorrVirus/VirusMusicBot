'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MusicManager = require('../src/structures/MusicManager');
const DatabaseService = require('../src/services/Database');
const { checkHealth, createHeartbeatWriter } = require('../src/healthcheck');
const { createUnresolvedTrack } = require('../src/utils/trackUtils');
const spotifyHelper = require('../src/utils/spotifyHelper');

function makeTrack(id, title = `Track ${id}`, author = 'Artist', sourceName = 'youtube') {
    return {
        encoded: `enc_${id}`,
        info: {
            identifier: id,
            isSeekable: true,
            author,
            length: 180000,
            isStream: false,
            position: 0,
            title,
            uri: `https://youtube.com/watch?v=${id}`,
            sourceName
        },
        pluginInfo: {},
        requester: { id: 'user_1', username: 'Tester' }
    };
}

function createRealisticEnv({ nodeState = 1 } = {}) {
    const db = new DatabaseService(':memory:');
    const playerUpdates = [];
    const shoukakuPlayers = new Map();

    const fakeNode = {
        name: 'Primary Node',
        state: nodeState,
        stats: {
            players: 0,
            playingPlayers: 0,
            memory: { used: 100e6, allocated: 256e6, free: 156e6, reservable: 1024e6 },
            cpu: { cores: 4, systemLoad: 0.1, lavalinkLoad: 0.05 },
            frameStats: { sent: 1000, deficit: 0, nulled: 0 },
            uptime: 60000
        },
        rest: {
            getPlayer: async () => ({ voice: { connected: true, ping: 18 } }),
            resolve: async () => ({ loadType: 'empty', data: {} })
        },
        disconnect: () => {}
    };

    const fakeShoukaku = Object.assign(new EventEmitter(), {
        nodes: new Map([['Primary Node', fakeNode]]),
        connections: new Map(),
        players: new Map(),
        getIdealNode: () => (fakeNode.state === 1 ? fakeNode : undefined),
        joinVoiceChannel: async ({ guildId }) => {
            const p = Object.assign(new EventEmitter(), {
                guildId,
                node: fakeNode,
                position: 0,
                update: async (opts, noReplace) => {
                    playerUpdates.push({ guildId, opts, noReplace });
                },
                stopTrack: async () => {},
                setPaused: async () => {},
                seekTo: async () => {},
                setGlobalVolume: async () => {},
                setFilters: async () => {}
            });
            fakeShoukaku.connections.set(guildId, { guildId });
            shoukakuPlayers.set(guildId, p);
            return p;
        },
        leaveVoiceChannel: async (guildId) => {
            fakeShoukaku.connections.delete(guildId);
            shoukakuPlayers.delete(guildId);
        }
    });

    const fakeClient = {
        user: { id: 'bot_1', setActivity: () => {}, displayAvatarURL: () => '' },
        guilds: { cache: new Map() },
        channels: { cache: new Map() },
        isReady: () => true
    };

    const manager = new MusicManager(fakeClient, { db, shoukaku: fakeShoukaku });
    fakeClient.manager = manager;

    return { db, manager, fakeClient, fakeShoukaku, fakeNode, shoukakuPlayers, playerUpdates };
}

// ─────────────────────────────────────────────────────────────────────────────
describe('P0 Heartbeat & Healthcheck (Tests 1-5)', () => {
    const tempFiles = [];
    afterEach(() => {
        while (tempFiles.length) {
            const f = tempFiles.pop();
            try { fs.unlinkSync(f); } catch (_) {}
        }
    });

    it('1. uses real MusicManager.getActiveNode() interface (not getIdealNode)', () => {
        const { db, manager, fakeClient } = createRealisticEnv({ nodeState: 1 });
        assert.equal(typeof manager.getIdealNode, 'undefined');
        assert.equal(typeof manager.getActiveNode, 'function');

        const hbFile = path.join(os.tmpdir(), `vmp-hb-1-${Date.now()}.json`);
        tempFiles.push(hbFile);

        const write = createHeartbeatWriter({ client: fakeClient, filePath: hbFile });
        assert.equal(write(), true);
        const res = checkHealth(hbFile);
        assert.equal(res.ok, true);
        db.close();
    });

    it('2. creates healthy heartbeat when dashboard is disabled', () => {
        const prevDash = process.env.DASHBOARD_ENABLED;
        process.env.DASHBOARD_ENABLED = 'false';
        const { db, fakeClient } = createRealisticEnv({ nodeState: 1 });
        const hbFile = path.join(os.tmpdir(), `vmp-hb-2-${Date.now()}.json`);
        tempFiles.push(hbFile);

        try {
            const write = createHeartbeatWriter({ client: fakeClient, filePath: hbFile });
            write();
            assert.equal(checkHealth(hbFile).ok, true);
        } finally {
            if (prevDash === undefined) delete process.env.DASHBOARD_ENABLED;
            else process.env.DASHBOARD_ENABLED = prevDash;
            db.close();
        }
    });

    it('3. periodic heartbeat refresh updates timestamp monotonically', async () => {
        const { db, fakeClient } = createRealisticEnv({ nodeState: 1 });
        const hbFile = path.join(os.tmpdir(), `vmp-hb-3-${Date.now()}.json`);
        tempFiles.push(hbFile);

        const write = createHeartbeatWriter({ client: fakeClient, filePath: hbFile });
        write();
        const first = JSON.parse(fs.readFileSync(hbFile, 'utf8')).ts;
        await new Promise(r => setTimeout(r, 25));
        write();
        const second = JSON.parse(fs.readFileSync(hbFile, 'utf8')).ts;
        assert.ok(second > first, `expected refreshed ts (${second}) > first (${first})`);
        db.close();
    });

    it('4. rejects missing, stale, malformed files and rate-limits unwritable path errors', () => {
        const { db, fakeClient } = createRealisticEnv({ nodeState: 1 });
        const missing = path.join(os.tmpdir(), `vmp-missing-${Date.now()}.json`);
        assert.equal(checkHealth(missing).ok, false);

        const stale = path.join(os.tmpdir(), `vmp-stale-${Date.now()}.json`);
        tempFiles.push(stale);
        fs.writeFileSync(stale, JSON.stringify({ ts: Date.now() - 60000, discordReady: true, lavalinkReady: true }));
        assert.equal(checkHealth(stale, 45000).ok, false);

        const malformed = path.join(os.tmpdir(), `vmp-bad-${Date.now()}.json`);
        tempFiles.push(malformed);
        fs.writeFileSync(malformed, '{not-json');
        assert.equal(checkHealth(malformed).ok, false);

        // Unwritable path (parent directory does not exist)
        const errorLogs = [];
        const mockLogger = { error: (...args) => errorLogs.push(args) };
        const badPath = path.join(os.tmpdir(), `nonexistent-dir-${Date.now()}`, 'hb.json');
        const writeBad = createHeartbeatWriter({
            client: fakeClient,
            filePath: badPath,
            logger: mockLogger,
            errorRateLimitMs: 60000
        });
        assert.equal(writeBad(), false);
        assert.equal(writeBad(), false);
        assert.equal(errorLogs.length, 1, 'error logging must be rate-limited');
        db.close();
    });

    it('5. marks lavalinkReady=false when getActiveNode() returns a disconnected fallback node (state !== 1)', () => {
        const { db, manager, fakeClient, fakeNode } = createRealisticEnv({ nodeState: 3 });
        // Verify getActiveNode() still returns the disconnected fallback node
        assert.equal(manager.getActiveNode(), fakeNode);

        const hbFile = path.join(os.tmpdir(), `vmp-hb-5-${Date.now()}.json`);
        tempFiles.push(hbFile);
        const write = createHeartbeatWriter({ client: fakeClient, filePath: hbFile });
        write();

        const data = JSON.parse(fs.readFileSync(hbFile, 'utf8'));
        assert.equal(data.lavalinkReady, false);
        const res = checkHealth(hbFile);
        assert.equal(res.ok, false);
        assert.match(res.reason, /Lavalink/i);
        db.close();
    });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('P0 Queue Auto-Advance & Event Filtering (Tests 6-13)', () => {
    it('6 & 7. advances 3+ queued tracks naturally with autoplay disabled', async () => {
        const { db, manager, shoukakuPlayers, playerUpdates } = createRealisticEnv();
        const player = await manager.createPlayer({ guildId: 'q_off', textId: 't1', voiceId: 'v1' });
        player.autoplay = false;

        await player.enqueueTracks([makeTrack('t1'), makeTrack('t2'), makeTrack('t3')]);
        const raw = shoukakuPlayers.get('q_off');
        assert.equal(player.current.info.identifier, 't1');

        for (const [expectedNext, prevId] of [['t2', 't1'], ['t3', 't2']]) {
            const attemptId = player.currentAttemptId;
            raw.emit('end', {
                track: { encoded: `enc_${prevId}`, userData: { attemptId } },
                reason: 'finished'
            });
            await new Promise(r => setTimeout(r, 40));
            assert.equal(player.current.info.identifier, expectedNext);
        }

        // 3rd track finishes -> queue empty, no autoplay
        raw.emit('end', {
            track: { encoded: 'enc_t3', userData: { attemptId: player.currentAttemptId } },
            reason: 'finished'
        });
        await new Promise(r => setTimeout(r, 40));
        assert.equal(player.current, null);
        assert.equal(playerUpdates.length, 3);
        db.close();
    });

    it('8. advances queued tracks naturally with autoplay enabled before triggering autoplay', async () => {
        const { db, manager, shoukakuPlayers } = createRealisticEnv();
        let autoplayCalls = 0;
        manager.resolver.findAutoplayTrack = async () => {
            autoplayCalls += 1;
            return makeTrack('auto_1');
        };

        const player = await manager.createPlayer({ guildId: 'q_on', textId: 't1', voiceId: 'v1' });
        player.autoplay = true;
        await player.enqueueTracks([makeTrack('a1'), makeTrack('a2'), makeTrack('a3')]);
        const raw = shoukakuPlayers.get('q_on');

        raw.emit('end', { track: { encoded: 'enc_a1', userData: { attemptId: player.currentAttemptId } }, reason: 'finished' });
        await new Promise(r => setTimeout(r, 40));
        assert.equal(player.current.info.identifier, 'a2');
        assert.equal(autoplayCalls, 0);

        raw.emit('end', { track: { encoded: 'enc_a2', userData: { attemptId: player.currentAttemptId } }, reason: 'finished' });
        await new Promise(r => setTimeout(r, 40));
        assert.equal(player.current.info.identifier, 'a3');
        assert.equal(autoplayCalls, 0);

        raw.emit('end', { track: { encoded: 'enc_a3', userData: { attemptId: player.currentAttemptId } }, reason: 'finished' });
        await new Promise(r => setTimeout(r, 40));
        assert.equal(player.current.info.identifier, 'auto_1');
        assert.equal(autoplayCalls, 1);
        db.close();
    });

    it('9. advances 3 Spotify unresolved playlist tracks via JIT resolution', async () => {
        const { db, manager, shoukakuPlayers } = createRealisticEnv();
        let resolveCount = 0;
        manager.resolver.resolveUnresolvedTrack = async (track) => {
            resolveCount += 1;
            return makeTrack(`sp_res_${resolveCount}`, track.title, track.artist, 'youtube');
        };

        const player = await manager.createPlayer({ guildId: 'sp_jit', textId: 't1', voiceId: 'v1' });
        await player.enqueueTracks([
            createUnresolvedTrack({ title: 'Song One', artist: 'Artist A', sourceName: 'spotify' }),
            createUnresolvedTrack({ title: 'Song Two', artist: 'Artist B', sourceName: 'spotify' }),
            createUnresolvedTrack({ title: 'Song Three', artist: 'Artist C', sourceName: 'spotify' })
        ]);

        const raw = shoukakuPlayers.get('sp_jit');
        assert.equal(player.current.info.identifier, 'sp_res_1');
        assert.equal(player.queue.length, 2);

        raw.emit('end', { track: { encoded: 'enc_sp_res_1', userData: { attemptId: player.currentAttemptId } }, reason: 'finished' });
        await new Promise(r => setTimeout(r, 50));
        assert.equal(player.current.info.identifier, 'sp_res_2');

        raw.emit('end', { track: { encoded: 'enc_sp_res_2', userData: { attemptId: player.currentAttemptId } }, reason: 'finished' });
        await new Promise(r => setTimeout(r, 50));
        assert.equal(player.current.info.identifier, 'sp_res_3');
        assert.equal(resolveCount, 3);
        db.close();
    });

    it('10. handles identical consecutive tracks cleanly and rejects delayed stale events', async () => {
        const { db, manager, shoukakuPlayers } = createRealisticEnv();
        const player = await manager.createPlayer({ guildId: 'ident', textId: 't1', voiceId: 'v1' });
        await player.enqueueTracks([makeTrack('dup'), makeTrack('dup'), makeTrack('final')]);

        const raw = shoukakuPlayers.get('ident');
        const attempt1 = player.currentAttemptId;

        raw.emit('end', { track: { encoded: 'enc_dup', userData: { attemptId: attempt1 } }, reason: 'finished' });
        await new Promise(r => setTimeout(r, 40));
        const attempt2 = player.currentAttemptId;
        assert.notEqual(attempt1, attempt2);
        assert.equal(player.current.info.identifier, 'dup');

        // Delayed duplicate end for attempt1 must be ignored
        raw.emit('end', { track: { encoded: 'enc_dup', userData: { attemptId: attempt1 } }, reason: 'finished' });
        await new Promise(r => setTimeout(r, 40));
        assert.equal(player.currentAttemptId, attempt2);

        // Genuine end for attempt2 advances to 'final'
        raw.emit('end', { track: { encoded: 'enc_dup', userData: { attemptId: attempt2 } }, reason: 'finished' });
        await new Promise(r => setTimeout(r, 40));
        assert.equal(player.current.info.identifier, 'final');
        db.close();
    });

    it('11. ignores duplicate and delayed track-end events', async () => {
        const { db, manager, shoukakuPlayers } = createRealisticEnv();
        const player = await manager.createPlayer({ guildId: 'dupend', textId: 't1', voiceId: 'v1' });
        await player.enqueueTracks([makeTrack('e1'), makeTrack('e2'), makeTrack('e3')]);
        const raw = shoukakuPlayers.get('dupend');
        const att1 = player.currentAttemptId;

        raw.emit('end', { track: { encoded: 'enc_e1', userData: { attemptId: att1 } }, reason: 'finished' });
        raw.emit('end', { track: { encoded: 'enc_e1', userData: { attemptId: att1 } }, reason: 'finished' });
        await new Promise(r => setTimeout(r, 50));

        assert.equal(player.current.info.identifier, 'e2');
        assert.equal(player.queue.length, 1);
        db.close();
    });

    it('12. natural completion racing with manual skip advances only once', async () => {
        const { db, manager, shoukakuPlayers } = createRealisticEnv();
        const player = await manager.createPlayer({ guildId: 'race1', textId: 't1', voiceId: 'v1' });
        await player.enqueueTracks([makeTrack('r1'), makeTrack('r2'), makeTrack('r3')]);
        const raw = shoukakuPlayers.get('race1');
        const att1 = player.currentAttemptId;

        const skipPromise = player.skip();
        raw.emit('end', { track: { encoded: 'enc_r1', userData: { attemptId: att1 } }, reason: 'finished' });
        await skipPromise;
        await new Promise(r => setTimeout(r, 50));

        assert.equal(player.current.info.identifier, 'r2');
        assert.equal(player.queue.length, 1);
        db.close();
    });

    it('13. failed track recovery skips dead track without halting remaining queue', async () => {
        const { db, manager, shoukakuPlayers } = createRealisticEnv();
        manager.resolver.resolveUnresolvedTrack = async (track) => {
            if (track.info?.identifier === 'bad2' || track.title === 'Bad 2') return null;
            return makeTrack('good3');
        };

        const player = await manager.createPlayer({ guildId: 'rec_q', textId: 't1', voiceId: 'v1' });
        await player.enqueueTracks([makeTrack('good1'), makeTrack('bad2', 'Bad 2'), makeTrack('good3', 'Good 3')]);
        const raw = shoukakuPlayers.get('rec_q');

        raw.emit('end', { track: { encoded: 'enc_good1', userData: { attemptId: player.currentAttemptId } }, reason: 'finished' });
        await new Promise(r => setTimeout(r, 50));
        assert.equal(player.current.info.identifier, 'bad2');

        raw.emit('exception', {
            track: { encoded: 'enc_bad2', userData: { attemptId: player.currentAttemptId } },
            exception: { message: 'Stream failed', severity: 'common' }
        });
        await new Promise(r => setTimeout(r, 60));
        assert.equal(player.current.info.identifier, 'good3');
        db.close();
    });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('P1 Spotify 429, Incomplete Fallback & TrackStuck Recovery (Tests 14-16)', () => {
    afterEach(() => {
        spotifyHelper._resetForTests();
    });

    it('14. respects Retry-After via cooldown, falls back immediately, deduplicates and briefly caches partial metadata', async () => {
        const waits = [];
        let apiCalls = 0;

        spotifyHelper._setTestHooks({
            sleepImpl: async (ms) => { waits.push(ms); },
            embedInfo: {
                getData: async () => ({ name: 'My Playlist' }),
                getTracks: async () => [{ name: 'Track A' }, { name: 'Track B' }]
            },
            fetchImpl: async (url) => {
                if (url.includes('open.spotify.com/embed/')) {
                    return {
                        ok: true,
                        status: 200,
                        text: async () => '{"accessToken":"tok_123","accessTokenExpirationTimestampMs":4102444800000}'
                    };
                }
                if (url.includes('api.spotify.com/v1/playlists/pl_429')) {
                    apiCalls += 1;
                    if (apiCalls === 1) {
                        return {
                            ok: false,
                            status: 429,
                            headers: { get: (k) => (k.toLowerCase() === 'retry-after' ? '2' : null) }
                        };
                    }
                    return {
                        ok: true,
                        status: 200,
                        json: async () => ({
                            total: 2,
                            next: null,
                            items: [
                                { track: { name: 'Track A', artists: [{ name: 'Artist 1' }], is_local: false } },
                                { track: { name: 'Track B', artists: [{ name: 'Artist 2' }], is_local: false } }
                            ]
                        })
                    };
                }
                throw new Error(`Unexpected URL: ${url}`);
            }
        });

        // Two concurrent calls must deduplicate into 1 logical fetch sequence
        const [r1, r2] = await Promise.all([
            spotifyHelper.getPlaylistTracks('pl_429'),
            spotifyHelper.getPlaylistTracks('pl_429')
        ]);

        assert.equal(apiCalls, 1); // No blocking retry
        assert.deepEqual(waits, []);
        assert.equal(r1.tracks.length, 2);
        assert.equal(r1.incomplete, true);
        assert.equal(r2.tracks.length, 2);

        // Cached 3rd call makes 0 extra API calls
        const r3 = await spotifyHelper.getPlaylistTracks('pl_429');
        assert.equal(apiCalls, 1);
        assert.equal(r3.tracks.length, 2);
        const other = await spotifyHelper.getPlaylistTracks('pl_other');
        assert.equal(apiCalls, 1);
        assert.equal(other.incomplete, true);
    });

    it('15. marks playlist incomplete=true when 429 forces embed scraper fallback', async () => {
        spotifyHelper._setTestHooks({
            sleepImpl: async () => {},
            embedInfo: {
                getData: async () => ({ name: 'Big Playlist' }),
                getTracks: async () => Array.from({ length: 50 }, (_, i) => ({ name: `Embed Track ${i}`, artist: 'Artist' }))
            },
            fetchImpl: async (url) => {
                if (url.includes('open.spotify.com/embed/')) {
                    return {
                        ok: true,
                        status: 200,
                        text: async () => '{"accessToken":"tok_429","accessTokenExpirationTimestampMs":4102444800000}'
                    };
                }
                return {
                    ok: false,
                    status: 429,
                    headers: { get: () => '1' }
                };
            }
        });

        const res = await spotifyHelper.getPlaylistTracks('pl_big');
        assert.equal(res.tracks.length, 50);
        assert.equal(res.incomplete, true, 'fallback after 429 must be flagged incomplete');
    });

    it('16. TrackStuck recovery preserves seek position, switches skipYouTube on 2nd retry, and respects MAX_TRACK_RETRIES', async () => {
        const { db, manager, shoukakuPlayers, playerUpdates } = createRealisticEnv();
        const resolveCalls = [];
        manager.resolver.resolveUnresolvedTrack = async (track, opts = {}) => {
            resolveCalls.push({ skipYouTube: Boolean(opts.skipYouTube) });
            return makeTrack(`rec_${resolveCalls.length}`);
        };

        const player = await manager.createPlayer({ guildId: 'stuck_rec', textId: 't1', voiceId: 'v1' });
        await player.enqueueTracks([makeTrack('orig'), makeTrack('after_stuck')]);
        const raw = shoukakuPlayers.get('stuck_rec');
        raw.position = 45000;

        // 1st stuck -> keeps YouTube, resumes at ~45000ms
        raw.emit('stuck', { track: { encoded: 'enc_orig', userData: { attemptId: player.currentAttemptId } }, thresholdMs: 10000 });
        await new Promise(r => setTimeout(r, 50));
        assert.equal(resolveCalls[0].skipYouTube, false);
        assert.equal(playerUpdates.at(-1).opts.position, 45000);

        // 2nd stuck -> switches skipYouTube=true
        raw.position = 60000;
        raw.emit('stuck', { track: { encoded: 'enc_rec_1', userData: { attemptId: player.currentAttemptId } }, thresholdMs: 10000 });
        await new Promise(r => setTimeout(r, 50));
        assert.equal(resolveCalls[1].skipYouTube, true);
        assert.equal(playerUpdates.at(-1).opts.position, 60000);

        // 3rd stuck -> exceeds MAX_TRACK_RETRIES (2), skips to 'after_stuck'
        raw.emit('stuck', { track: { encoded: 'enc_rec_2', userData: { attemptId: player.currentAttemptId } }, thresholdMs: 10000 });
        await new Promise(r => setTimeout(r, 50));
        assert.equal(resolveCalls.length, 2);
        assert.equal(player.current.info.identifier, 'after_stuck');
        db.close();
    });
});
