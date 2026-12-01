const { test } = require('node:test');
const assert = require('node:assert/strict');
const play = require('../src/commands/play');
function fixture() {
    let finish;
    const resolution = new Promise(r => { finish = r; });
    const events = [];
    const player = { voiceId: 'voice', playRequestGeneration: 0, isDestroyed: () => false,
        enqueueTracks: async () => { events.push('enqueue'); return { added: 1 }; } };
    let current;
    const manager = { getPlayer: () => current, createPlayer: async () => { events.push('connect'); current = player; return player; },
        resolve: () => { events.push('resolve'); return resolution; } };
    const channel = { id: 'voice', permissionsFor: () => ({ has: () => true }) };
    const interaction = { guild: { id: 'test', members: { me: { voice: {} } } }, member: { voice: { channel } },
        channel: { id: 'text' }, user: { id: 'user' }, options: { getString: () => 'song' },
        deferReply: async () => {}, editReply: async payload => { events.push(payload.content || 'reply'); } };
    return { player, manager, interaction, events, finish };
}
const result = { type: 'track', tracks: [{ info: { title: 'Song', author: 'Artist', length: 1000 } }] };
test('voice connection and feedback start before resolution completes', async () => {
    const f = fixture();
    const task = play.execute(f.interaction, { manager: f.manager });
    await new Promise(setImmediate);
    assert.ok(f.events.includes('connect'));
    assert.ok(f.events.includes('resolve'));
    assert.ok(f.events.includes('Connecting / searching for music…'));
    assert.ok(!f.events.includes('enqueue'));
    f.finish(result);
    await task;
    assert.ok(f.events.includes('enqueue'));
});
test('stop generation invalidates a pending play request', async () => {
    const f = fixture();
    const task = play.execute(f.interaction, { manager: f.manager });
    await new Promise(setImmediate);
    f.player.playRequestGeneration++;
    f.finish(result);
    await task;
    assert.ok(!f.events.includes('enqueue'));
});
test('moving voice channels cancels pending play', async () => {
    const f = fixture();
    const task = play.execute(f.interaction, { manager: f.manager });
    await new Promise(setImmediate);
    f.interaction.member.voice.channel = { id: 'other' };
    f.finish(result);
    await task;
    assert.ok(!f.events.includes('enqueue'));
});
