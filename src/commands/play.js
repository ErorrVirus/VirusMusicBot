const { SlashCommandBuilder } = require('discord.js');
const { errorEmbed, successEmbed } = require('../utils/embedBuilder');
const { checkBotVoicePermissions } = require('../utils/permissions');
const { formatTrackLink, formatTrackDuration } = require('../utils/trackUtils');

const logger = require('../utils/logger');
const pending = new Set();

module.exports = {
    data: new SlashCommandBuilder()
        .setName('play')
        .setDescription('Play a song, artist, album, playlist, or stream URL.')
        .addStringOption(option =>
            option.setName('query')
                .setDescription('Song name, artist, YouTube, Spotify, SoundCloud, Apple Music, Deezer, Tidal, or stream URL')
                .setRequired(true)
        ),

    async execute(interaction, client) {
        await interaction.deferReply();

        const query = interaction.options.getString('query').trim();
        const voiceChannel = interaction.member?.voice?.channel;

        if (!voiceChannel) {
            return interaction.editReply({ embeds: [errorEmbed('You must be in a voice channel to use this command.')] });
        }

        const botVoiceChannelId = interaction.guild.members.me?.voice?.channelId;
        if (botVoiceChannelId && botVoiceChannelId !== voiceChannel.id) {
            return interaction.editReply({ embeds: [errorEmbed('I am already playing in another voice channel.')] });
        }

        const permError = checkBotVoicePermissions(interaction.guild, voiceChannel);
        if (permError) {
            return interaction.editReply({ embeds: [errorEmbed(permError)] });
        }

        if (!client.manager) {
            return interaction.editReply({ embeds: [errorEmbed('The music system is starting up. Please wait a few seconds.')] });
        }

        const guildId = interaction.guild.id;
        if (pending.has(guildId)) {
            return interaction.editReply({ embeds: [errorEmbed('A play request is already loading. Please wait for it to finish.')] });
        }
        pending.add(guildId);
        const started = Date.now();
        let player;
        try {
            // Start both operations immediately, and observe both failures.
            const connection = client.manager.createPlayer({
                guildId, textId: interaction.channel.id, voiceId: voiceChannel.id
            });
            const generation = client.manager.getPlayer(guildId)?.playRequestGeneration;
            const resolution = Promise.resolve().then(() => client.manager.resolve(query, interaction.user));
            const feedback = interaction.editReply({ content: 'Connecting / searching for music…' }).catch(() => {});
            const [connected, resolved] = await Promise.allSettled([
                connection.then(p => { player = p; return p; }),
                resolution.then(result => {
                    logger.info('Play', 'Music resolution completed', { guildId, resolveMs: Date.now() - started });
                    return result;
                })
            ]);
            await feedback;
            if (connected.status === 'rejected') throw connected.reason;
            if (resolved.status === 'rejected') throw resolved.reason;
            const result = resolved.value;
            if (player.isDestroyed() || client.manager.getPlayer(guildId) !== player || player.voiceId !== voiceChannel.id || interaction.member?.voice?.channel?.id !== voiceChannel.id || player.playRequestGeneration !== generation) {
                return interaction.editReply({ content: null, embeds: [errorEmbed('Playback request cancelled.')] });
            }
            if (!result?.tracks?.length) {
                return interaction.editReply({ content: null, embeds: [errorEmbed('No matching playable tracks were found for that query.')] });
            }
            const { added, truncated, cancelled } = await player.enqueueTracks(result.tracks, { playIfIdle: true, generation });
            if (cancelled) return interaction.editReply({ content: null, embeds: [errorEmbed('Playback request cancelled.')] });
            logger.info('Play', 'Enqueue completed', { guildId, totalMs: Date.now() - started, added });
            if (added === 0) {
                return interaction.editReply({
                    content: null, embeds: [errorEmbed(`Queue limit reached (**${player.maxQueueSize}** tracks). Remove tracks or use \`/clear\`.`)]
                });
            }

            if (result.type === 'playlist') {
                const truncNote = (result.truncated || truncated) ? ` *(capped to ${added})*` : '';
                const partialNote = result.incomplete ? ' *(partial load — Spotify rate-limited or embed fallback)*' : '';
                return interaction.editReply({
                    content: null, embeds: [successEmbed(`📋 Added **${added}** tracks from **${result.playlistName}**${truncNote}${partialNote} to the queue.`)]
                });
            }

            const track = result.tracks[0];
            return interaction.editReply({
                content: null, embeds: [successEmbed(`Added ${formatTrackLink(track, true)} \`[${formatTrackDuration(track)}]\` to the queue.`)]
            });
        } catch (err) {
            const safeMsg = err?.message || 'Unknown playback error';
            return interaction.editReply({
                content: null, embeds: [errorEmbed(`Could not play that track:\n\`${safeMsg.slice(0, 400)}\``)]
            });
        } finally {
            pending.delete(guildId);
        }
    }
};
