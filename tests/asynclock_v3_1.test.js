'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const AsyncLock = require('../src/structures/AsyncLock');
const MusicManager = require('../src/structures/MusicManager');
const DatabaseService = require('../src/services/Database');

function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function makeTrack(id, title = `Track ${id}`) {
    return {
        encoded: `enc_${id}`,
        info: {
            identifier: id,
            isSeekable: true,
            author: 'Artist',
            length: 180000,
            isStream: false,
            position: 0,
            title,
            uri: `https://youtube.com/watch?v=${id}`,
            sourceName: 'youtube'
        },
        pluginInfo: {},
        requester: { id: 'u1', username: 'Tester' }
    };
}

describe('AsyncLock Concurrency & Timeout Corrections (V3.1)', () => {
    it('1. Operation A holds lock -> B times out -> C arrives -> C cannot execute until A releases, B never executes', async () => {
        const lock = new AsyncLock(1000);
        const order = [];
        let releaseA;
        let bExecuted = false;

        // Operation A acquires immediately and holds
        const promiseA = lock.runExclusive('guild_1', async () => {
            order.push('A_start');
            await new Promise(resolve => { releaseA = resolve; });
            order.push('A_end');
            return 'A_done';
        });

        await delay(20);
        assert.equal(lock.isLocked('guild_1'), true);

        // Operation B waits with 40ms timeout, times out while A is still holding
        let bError = null;
        const promiseB = lock.runExclusive('guild_1', async () => {
            bExecuted = true;
            order.push('B_run');
        }, 40).catch(err => {
            bError = err;
            order.push('B_timeout');
        });

        await delay(60);
        assert.ok(bError, 'B should have rejected with timeout error');
        assert.match(bError.message, /AsyncLock acquire timeout/);
        assert.equal(bExecuted, false, 'B callback must never execute');
        // While A is still holding, queue must NOT be deleted!
        assert.equal(lock.isLocked('guild_1'), true, 'Lock must still be reported as locked while A holds it');

        // Operation C arrives after B has already timed out
        let cStarted = false;
        const promiseC = lock.runExclusive('guild_1', async () => {
            cStarted = true;
            order.push('C_start');
            await delay(15);
            order.push('C_end');
            return 'C_done';
        }, 1000);

        await delay(20);
        // C must NOT execute until A releases!
        assert.equal(cStarted, false, 'C cannot execute while A still holds the lock');

        // Now release A
        releaseA();
        const [resA, resC] = await Promise.all([promiseA, promiseC]);
        await promiseB;

        assert.equal(resA, 'A_done');
        assert.equal(resC, 'C_done');
        assert.equal(bExecuted, false);

        assert.deepEqual(order, [
            'A_start',
            'B_timeout',
            'A_end',
            'C_start',
            'C_end'
        ]);

        // After all complete, lock is clean
        assert.equal(lock.isLocked('guild_1'), false);
    });

    it('2. Maximum concurrent execution for the same guild is strictly one', async () => {
        const lock = new AsyncLock(5000);
        let concurrent = 0;
        let maxConcurrent = 0;
        const executed = [];

        const tasks = Array.from({ length: 10 }, (_, i) => {
            return lock.runExclusive('concurrent_guild', async () => {
                concurrent += 1;
                if (concurrent > maxConcurrent) maxConcurrent = concurrent;
                await delay(10 + (i % 3) * 5);
                executed.push(i);
                concurrent -= 1;
            });
        });

        await Promise.all(tasks);
        assert.equal(maxConcurrent, 1, 'Maximum concurrency must never exceed 1');
        assert.equal(executed.length, 10);
        assert.equal(lock.isLocked('concurrent_guild'), false);
    });

    it('3. Multiple timed-out waiters do not corrupt the queue', async () => {
        const lock = new AsyncLock(5000);
        let releaseHolder;
        const events = [];

        // Holder keeps lock for 120ms
        const holderPromise = lock.runExclusive('multi_timeout', async () => {
            events.push('holder_start');
            await new Promise(r => { releaseHolder = r; });
            events.push('holder_end');
        });

        await delay(15);

        // Waiter 1 times out at 30ms
        const w1 = lock.runExclusive('multi_timeout', async () => {
            events.push('w1_run');
        }, 30).catch(err => {
            events.push('w1_timeout');
            return 'w1_timed_out';
        });

        // Waiter 2 times out at 50ms
        const w2 = lock.runExclusive('multi_timeout', async () => {
            events.push('w2_run');
        }, 50).catch(err => {
            events.push('w2_timeout');
            return 'w2_timed_out';
        });

        // Waiter 3 times out at 70ms
        const w3 = lock.runExclusive('multi_timeout', async () => {
            events.push('w3_run');
        }, 70).catch(err => {
            events.push('w3_timeout');
            return 'w3_timed_out';
        });

        await delay(90);
        // All 3 should have timed out, none ran
        assert.equal(lock.isLocked('multi_timeout'), true);

        // Waiter 4 arrives with long timeout and should execute after holder releases
        const w4 = lock.runExclusive('multi_timeout', async () => {
            events.push('w4_start');
            await delay(10);
            events.push('w4_end');
            return 'w4_done';
        }, 2000);

        await delay(20);
        assert.ok(!events.includes('w4_start'), 'w4 must not run until holder releases');

        // Release holder
        releaseHolder();
        const [, res1, res2, res3, res4] = await Promise.all([holderPromise, w1, w2, w3, w4]);

        assert.equal(res1, 'w1_timed_out');
        assert.equal(res2, 'w2_timed_out');
        assert.equal(res3, 'w3_timed_out');
        assert.equal(res4, 'w4_done');

        assert.ok(!events.includes('w1_run'));
        assert.ok(!events.includes('w2_run'));
        assert.ok(!events.includes('w3_run'));
        assert.ok(events.includes('w4_start'));
        assert.ok(events.includes('w4_end'));

        assert.equal(lock.isLocked('multi_timeout'), false);
    });

    it('4. Lock cleanup after successful and failed operations', async () => {
        const lock = new AsyncLock(1000);

        // Successful execution cleans up
        await lock.runExclusive('clean_1', async () => {
            return 'ok';
        });
        assert.equal(lock.isLocked('clean_1'), false);

        // Failed execution (throws) cleans up and rethrows
        let caught = null;
        try {
            await lock.runExclusive('clean_2', async () => {
                throw new Error('boom');
            });
        } catch (err) {
            caught = err;
        }
        assert.ok(caught);
        assert.equal(caught.message, 'boom');
        assert.equal(lock.isLocked('clean_2'), false);

        // Subsequent operation on clean_2 works normally
        const subsequent = await lock.runExclusive('clean_2', async () => 'recovered');
        assert.equal(subsequent, 'recovered');
        assert.equal(lock.isLocked('clean_2'), false);
    });

    it('5. All waiters time out -> lock cleans up completely after holder finishes', async () => {
        const lock = new AsyncLock(1000);
        let releaseHolder;

        const holder = lock.runExclusive('all_timeout', async () => {
            await new Promise(r => { releaseHolder = r; });
        });

        await delay(10);
        const w1 = lock.runExclusive('all_timeout', async () => {}, 25).catch(() => 't1');
        const w2 = lock.runExclusive('all_timeout', async () => {}, 35).catch(() => 't2');

        await delay(50);
        assert.equal(await w1, 't1');
        assert.equal(await w2, 't2');
        assert.equal(lock.isLocked('all_timeout'), true);

        // Holder finally releases, and since no new waiters arrived, queue must delete
        releaseHolder();
        await holder;
        await delay(10);

        assert.equal(lock.isLocked('all_timeout'), false);

        // New operation acquires immediately
        const res = await lock.runExclusive('all_timeout', async () => 'fresh');
        assert.equal(res, 'fresh');
        assert.equal(lock.isLocked('all_timeout'), false);
    });

    it('6. Legitimate track completion during slow resolution does not permanently stall playlist progression', async () => {
        const db = new DatabaseService(':memory:');
        const fakeNode = {
            name: 'Primary Node',
            state: 1,
            stats: { players: 0, playingPlayers: 0 },
            rest: {
                getPlayer: async () => ({ state: { connected: true, ping: 15 } }),
                resolve: async () => ({ loadType: 'empty', data: {} })
            },
            disconnect: () => {}
        };

        let rawPlayerInstance;
        const fakeShoukaku = Object.assign(new EventEmitter(), {
            nodes: new Map([['Primary Node', fakeNode]]),
            connections: new Map(),
            players: new Map(),
            getIdealNode: () => fakeNode,
            joinVoiceChannel: async ({ guildId }) => {
                const p = Object.assign(new EventEmitter(), {
                    guildId,
                    node: fakeNode,
                    position: 0,
                    update: async () => {},
                    stopTrack: async () => {},
                    setPaused: async () => {},
                    seekTo: async () => {},
                    setGlobalVolume: async () => {},
                    setFilters: async () => {}
                });
                rawPlayerInstance = p;
                fakeShoukaku.connections.set(guildId, { guildId });
                fakeShoukaku.players.set(guildId, p);
                return p;
            },
            leaveVoiceChannel: async (guildId) => {
                fakeShoukaku.connections.delete(guildId);
                fakeShoukaku.players.delete(guildId);
            }
        });

        const fakeClient = {
            user: { id: 'bot_1', setActivity: () => {}, displayAvatarURL: () => '' },
            guilds: { cache: new Map() },
            channels: { cache: new Map() },
            isReady: () => true
        };

        const manager = new MusicManager(fakeClient, { db, shoukaku: fakeShoukaku });

        const player = await manager.createPlayer({ guildId: 'slow_res', textId: 't1', voiceId: 'v1' });
        await player.enqueueTracks([makeTrack('track_1'), makeTrack('track_2')]);

        assert.equal(player.current.info.identifier, 'track_1');
        const att1 = player.currentAttemptId;

        // Simulate an operation that holds the lock briefly
        let finishSlowOp;
        const slowOp = player.lock.runExclusive(player.guildId, async () => {
            await new Promise(r => { finishSlowOp = r; });
        });

        // Track 1 emits end event while slow operation is holding the lock
        rawPlayerInstance.emit('end', {
            track: { encoded: 'enc_track_1', userData: { attemptId: att1 } },
            reason: 'finished'
        });

        await delay(50);
        // Release the slow operation
        finishSlowOp();
        await slowOp;

        // Allow end event to process and advance
        await delay(100);

        // Player must have advanced to track_2, not permanently stalled!
        assert.equal(player.current.info.identifier, 'track_2');
        assert.equal(player.queue.length, 0);

        db.close();
    });
});
