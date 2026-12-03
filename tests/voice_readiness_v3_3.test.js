const {test}=require('node:test');
const assert=require('node:assert/strict');
const MusicPlayer=require('../src/structures/MusicPlayer');
test('voice readiness uses Lavalink player state and retries transient REST failure', async()=>{
 let calls=0;
 const p={voiceConnected:false,voicePing:-1,_idleTimerToken:0,guildId:'test',isDestroyed:()=>false,player:{node:{rest:{getPlayer:async()=>{calls++;if(calls===1)throw Error('not ready');return {voice:{},state:{connected:calls>=3,ping:42}};}}}}};
 await MusicPlayer.prototype._waitForVoiceReady.call(p);
 assert.equal(calls,3);assert.equal(p.voiceConnected,true);assert.equal(p.voicePing,42);
});
