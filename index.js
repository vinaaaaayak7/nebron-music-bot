import 'dotenv/config';
import { Agent, CardBuilder, Scopes } from 'nebron-bot-sdk';
import { MusicPlayer } from './src/player.js';
import { formatDuration, ZenuxsMusicClient } from './src/zenuxsMusic.js';

const BOT_TOKEN = process.env.BOT_TOKEN?.trim();
const ZENUXS_MUSIC_API_KEY = process.env.ZENUXS_MUSIC_API_KEY?.trim();
const ZENUXS_MUSIC_BASE_URL = (
  process.env.ZENUXS_MUSIC_BASE_URL ?? 'https://music.zenuxs.in/api/v1'
).trim();
const NEBRON_BASE_URL = (process.env.NEBRON_BASE_URL ?? 'https://bot.nebron.live').trim();
const PREFIX = process.env.PREFIX ?? '!';

if (!BOT_TOKEN) {
  console.error('Error: BOT_TOKEN is missing in .env');
  process.exit(1);
}

if (!ZENUXS_MUSIC_API_KEY) {
  console.error('Error: ZENUXS_MUSIC_API_KEY is missing in .env');
  process.exit(1);
}

const music = new ZenuxsMusicClient({
  apiKey: ZENUXS_MUSIC_API_KEY,
  baseUrl: ZENUXS_MUSIC_BASE_URL,
});

const agent = new Agent({
  scopes: [
    Scopes.Spaces,
    Scopes.Messages,
    Scopes.MessageContent,
    Scopes.Actions,
    Scopes.VoiceConnect,
    Scopes.VoiceStates,
  ],
  baseUrl: NEBRON_BASE_URL,
  // Managed manually because nebron-bot-sdk calls .unref() on its reconnect timer
  autoReconnect: false,
});

const SLASH_COMMANDS = [
  {
    name: 'play',
    description: 'Search and play or queue a song from Zenuxs Music',
    type: 'slash',
    options: [
      {
        name: 'query',
        description: 'Song name or YouTube ID',
        type: 'STRING',
        required: true,
      },
    ],
  },
  {
    name: 'search',
    description: 'Search top 5 matching tracks',
    type: 'slash',
    options: [
      {
        name: 'query',
        description: 'Search query',
        type: 'STRING',
        required: true,
      },
    ],
  },
  { name: 'top', description: 'Show top played tracks on Zenuxs Music', type: 'slash' },
  {
    name: 'join',
    description: 'Join your current voice channel (or pass a channel ID)',
    type: 'slash',
    options: [
      {
        name: 'channel_id',
        description: 'Optional voice channel ID',
        type: 'STRING',
        required: false,
      },
    ],
  },
  { name: 'pause', description: 'Pause playback', type: 'slash' },
  { name: 'resume', description: 'Resume playback', type: 'slash' },
  { name: 'skip', description: 'Skip the current song', type: 'slash' },
  { name: 'stop', description: 'Stop playback, clear queue, and leave voice channel', type: 'slash' },
  { name: 'leave', description: 'Leave the voice channel', type: 'slash' },
  { name: 'queue', description: 'Show upcoming song queue', type: 'slash' },
  { name: 'clear', description: 'Clear upcoming tracks in the queue', type: 'slash' },
  { name: 'np', description: 'Show currently playing track', type: 'slash' },
  {
    name: 'volume',
    description: 'Get or set playback volume (0-200)',
    type: 'slash',
    options: [
      {
        name: 'level',
        description: 'Volume percentage (0-200)',
        type: 'INTEGER',
        required: false,
      },
    ],
  },
  { name: 'loop', description: 'Toggle current-track loop mode', type: 'slash' },
  { name: 'autoplay', description: 'Toggle automatic playback of related songs', type: 'slash' },
  { name: 'usage', description: 'Show Zenuxs Music API daily quota usage', type: 'slash' },
  { name: 'help', description: 'Show all music bot commands', type: 'slash' },
  { name: 'ping', description: 'Check if the music bot is online', type: 'slash' },
];

// Track userId -> voiceChannelId from voiceStateUpdate events
const userVoiceChannels = new Map();
// Track spaceId/channel key -> MusicPlayer
const players = new Map();

let shuttingDown = false;
let reconnectTimer = null;
let reconnectAttempts = 0;
let commandsRegistered = false;

function getPlayerKey(ctx) {
  return ctx.spaceId || ctx.guildId || ctx.channelId;
}

function getOrCreatePlayer(ctx, voiceChannelId) {
  const key = getPlayerKey(ctx);
  let player = players.get(key);
  if (!player) {
    player = new MusicPlayer({
      agent,
      musicClient: music,
      spaceId: ctx.spaceId || ctx.guildId,
      channelId: voiceChannelId,
      textChannelId: ctx.channelId,
    });
    players.set(key, player);
  } else {
    player.textChannelId = ctx.channelId;
    if (voiceChannelId) {
      player.voiceChannelId = voiceChannelId;
    }
  }
  return player;
}

async function registerSlashCommands() {
  if (commandsRegistered) return;
  let ok = 0;
  for (const cmd of SLASH_COMMANDS) {
    try {
      await agent.triggers.register(cmd);
      ok += 1;
    } catch (err) {
      console.warn(`[Commands] Failed to register /${cmd.name}:`, err?.message ?? err);
    }
  }
  commandsRegistered = ok > 0;
  console.log(`[Commands] Registered ${ok}/${SLASH_COMMANDS.length} slash commands.`);
}

function scheduleReconnect(reason) {
  if (shuttingDown || reconnectTimer) return;
  reconnectAttempts += 1;
  const delayMs = Math.min(30_000, 2000 * 2 ** (reconnectAttempts - 1));
  console.warn(
    `Reconnecting in ${Math.round(delayMs / 1000)}s (attempt #${reconnectAttempts}, ${reason})...`
  );
  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;
    if (shuttingDown) return;
    try {
      await agent.login(BOT_TOKEN);
    } catch (err) {
      console.error('Reconnect failed:', err?.message ?? err);
      scheduleReconnect('retry after error');
    }
  }, delayMs);
}

agent.onReady((ready) => {
  reconnectAttempts = 0;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  console.log(`Connected as ${ready.bot.name} (${ready.bot.id})`);
  const initialVoiceStates = Array.isArray(ready.voiceStates)
    ? ready.voiceStates
    : Array.isArray(ready.voice_states)
      ? ready.voice_states
      : [];
  let seededVoiceCount = 0;
  for (const vs of initialVoiceStates) {
    if (vs?.userId && vs?.channelId && !String(vs.userId).startsWith("bot:")) {
      userVoiceChannels.set(vs.userId, vs.channelId);
      seededVoiceCount += 1;
    }
  }
  if (seededVoiceCount > 0) {
    console.log(`[VoiceState] Seeded ${seededVoiceCount} active voice user(s) on READY.`);
  }
  console.log(`Prefix: "${PREFIX}" | Slash: "/" | Spaces: ${ready.spaces?.length ?? 0}`, ready.spaces);
  agent.setPresence({
    status: 'online',
    activity: `/play <song> | /autoplay | ${PREFIX}help`,
  });
  void registerSlashCommands();
});

agent.on('voiceStateUpdate', (_oldState, newState) => {
  if (!newState?.userId) return;
  console.log('[VoiceState]', {
    userId: newState.userId,
    channelId: newState.channelId,
    spaceId: newState.spaceId ?? newState.guildId,
    action: newState.action,
  });
  if (newState.channelId) {
    userVoiceChannels.set(newState.userId, newState.channelId);
  } else {
    userVoiceChannels.delete(newState.userId);
  }
});

agent.on('disconnect', (code, reason) => {
  console.warn(`Gateway disconnected (code=${code}, reason=${reason || 'none'})`);
  if (code === 4004) {
    console.error('Invalid BOT_TOKEN (4004). Stopping reconnect attempts.');
    return;
  }
  scheduleReconnect(`code=${code}`);
});

agent.on('error', (err) => {
  console.error('Agent error:', err);
});

async function resolveVoiceChannel(ctx, explicitChannelId) {
  if (explicitChannelId) return explicitChannelId;
  const existingPlayer = players.get(getPlayerKey(ctx));
  if (existingPlayer?.connection?.connected) return existingPlayer.voiceChannelId;
  if (ctx.userId && userVoiceChannels.has(ctx.userId)) {
    return userVoiceChannels.get(ctx.userId);
  }
  if (ctx.userId && ctx.spaceId) {
    try {
      const res = await fetch(
        `${NEBRON_BASE_URL.replace(/\/+$/, "")}/spaces/${encodeURIComponent(ctx.spaceId)}/voice-states`,
        {
          headers: {
            Authorization: `Bot ${BOT_TOKEN}`,
            Accept: "application/json",
          },
          signal: AbortSignal.timeout(4000),
        }
      );
      if (res.ok) {
        const data = await res.json();
        const states = Array.isArray(data?.voiceStates) ? data.voiceStates : [];
        for (const vs of states) {
          if (vs?.userId && vs?.channelId && !String(vs.userId).startsWith("bot:")) {
            userVoiceChannels.set(vs.userId, vs.channelId);
          }
        }
        if (userVoiceChannels.has(ctx.userId)) {
          return userVoiceChannels.get(ctx.userId);
        }
      }
    } catch (err) {
      console.warn("[VoiceState] REST fallback lookup failed:", err?.message ?? err);
    }
  }
  return null;
}

async function handleCommand(ctx) {
  const { command, args, reply } = ctx;

  if (command === 'ping') {
    await reply('Pong! Music bot is online.');
    return;
  }

  if (command === 'help') {
    const card = new CardBuilder()
      .setTitle('Nebron Music Bot Commands')
      .setDescription(`Use \`/\` slash commands or \`${PREFIX}\` prefix | Powered by Zenuxs Music API`)
      .setColor('#18a8ff')
      .addFields(
        { name: '/play <song>', value: `Search and play/queue a song (prefix: \`${PREFIX}p\`)`, inline: false },
        { name: '/autoplay', value: 'Toggle automatic related songs when the queue ends', inline: false },
        { name: '/search <query>', value: 'Search top 5 matching tracks', inline: false },
        { name: '/top', value: 'Show top played tracks on Zenuxs Music', inline: false },
        { name: '/join [channel_id]', value: 'Join your current voice channel (or by ID)', inline: false },
        { name: '/pause / /resume', value: 'Pause or resume playback', inline: false },
        { name: '/skip', value: 'Skip the current song', inline: false },
        { name: '/stop / /leave', value: 'Clear queue and leave voice channel', inline: false },
        { name: '/queue / /clear', value: 'View or clear the upcoming queue', inline: false },
        { name: '/np', value: 'Show currently playing track', inline: false },
        { name: '/volume <0-200>', value: 'Adjust playback volume', inline: false },
        { name: '/loop', value: 'Toggle current-track loop mode', inline: false },
        { name: '/usage', value: 'Show Zenuxs Music API daily quota usage', inline: false }
      );
    await reply({ cards: [card] });
    return;
  }

  if (command === 'search') {
    if (!args) {
      await reply(`Usage: \`/search query:<song name>\` or \`${PREFIX}search <song name>\``);
      return;
    }
    const songs = await music.search(args, 5);
    if (songs.length === 0) {
      await reply(`No results found for ${args}.`);
      return;
    }
    const lines = songs.map(
      (s, i) => `${i + 1}. ${s.title} — ${s.artist || 'Unknown'} (${formatDuration(s.duration)})`
    );
    const card = new CardBuilder()
      .setTitle(`Search results: ${args}`)
      .setDescription(lines.join('\n'))
      .setColor('#6366f1');
    await reply({ cards: [card] });
    return;
  }

  if (command === 'top') {
    const songs = await music.getTop(10);
    if (songs.length === 0) {
      await reply('No top songs returned right now.');
      return;
    }
    const lines = songs.map(
      (s, i) => `${i + 1}. ${s.title} — ${s.artist || 'Unknown'} (${formatDuration(s.duration)})`
    );
    const card = new CardBuilder()
      .setTitle('Top Songs on Zenuxs Music')
      .setDescription(lines.join('\n'))
      .setColor('#18a8ff');
    await reply({ cards: [card] });
    return;
  }

  if (command === 'usage') {
    const usage = await music.getUsage();
    await reply(`API Usage: \`${JSON.stringify(usage)}\``);
    return;
  }

  if (command === 'join') {
    const voiceChannelId = await resolveVoiceChannel(ctx, args || null);
    if (!voiceChannelId) {
      await reply(
        `Join a voice channel first, or pass the ID: \`/join channel_id:<voiceChannelId>\``
      );
      return;
    }
    const player = getOrCreatePlayer(ctx, voiceChannelId);
    await player.ensureConnected(voiceChannelId);
    await reply(`Joined voice channel \`${voiceChannelId}\`.`);
    return;
  }

  if (command === 'play' || command === 'p') {
    if (!args) {
      await reply(`Usage: \`/play query:<song name or youtubeId>\` or \`${PREFIX}play <song>\``);
      return;
    }

    const voiceChannelId = await resolveVoiceChannel(ctx, null);
    if (!voiceChannelId) {
      await reply(
        `Voice channel not detected. Rejoin a voice channel or use \`/join channel_id:<voiceChannelId>\` first.`
      );
      return;
    }

    const songs = await music.search(args, 1);
    if (songs.length === 0) {
      await reply(`No song found for ${args}.`);
      return;
    }

    const song = songs[0];
    const player = getOrCreatePlayer(ctx, voiceChannelId);
    const track = {
      youtubeId: song.youtubeId,
      title: song.title,
      artist: song.artist || 'Unknown Artist',
      duration: song.duration || 0,
      thumbnail: song.thumbnail || null,
      requestedBy: ctx.userId || 'user',
    };

    const wasPlaying = player.playing || Boolean(player.current);
    const card = new CardBuilder()
      .setTitle(wasPlaying ? 'Added to Queue' : 'Loading Track')
      .setDescription(
        `${track.title}\nArtist: ${track.artist}\nDuration: ${formatDuration(track.duration)}${
          wasPlaying ? '' : '\nStatus: Connecting & buffering...'
        }`
      )
      .setColor(wasPlaying ? '#a78bfa' : '#18a8ff');
    const sentMsg = await reply({ cards: [card] });
    if (sentMsg && typeof sentMsg.edit === 'function') {
      track.statusMsg = sentMsg;
    }
    player.enqueue(track);
    return;
  }

  if (command === 'autoplay' || command === 'ap') {
    const existing = players.get(getPlayerKey(ctx));
    if (!existing) {
      const voiceChannelId = await resolveVoiceChannel(ctx, null);
      const player = getOrCreatePlayer(ctx, voiceChannelId);
      const enabled = player.toggleAutoplay();
      await reply(
        `Autoplay is now **${enabled ? 'ON' : 'OFF'}**. Related songs will play automatically after your queue finishes.`
      );
      return;
    }
    const enabled = existing.toggleAutoplay();
    await reply(
      `Autoplay is now **${enabled ? 'ON' : 'OFF'}**. ${
        enabled ? 'Related songs will play automatically after the queue ends.' : 'Stopped queuing related songs.'
      }`
    );
    return;
  }

  const player = players.get(getPlayerKey(ctx));
  if (!player) {
    if (
      [
        'pause',
        'resume',
        'skip',
        'next',
        'stop',
        'leave',
        'queue',
        'q',
        'np',
        'nowplaying',
        'volume',
        'vol',
        'loop',
        'clear',
      ].includes(command)
    ) {
      await reply('Nothing is playing right now.');
    }
    return;
  }

  if (command === 'pause') {
    await reply(player.pause() ? 'Paused playback.' : 'Playback is already paused or idle.');
    return;
  }

  if (command === 'resume') {
    await reply(player.resume() ? 'Resumed playback.' : 'Playback is not paused.');
    return;
  }

  if (command === 'skip' || command === 'next') {
    await reply(player.skip() ? 'Skipped current track.' : 'Nothing to skip.');
    return;
  }

  if (command === 'stop' || command === 'leave') {
    await player.stop();
    players.delete(getPlayerKey(ctx));
    await reply('Stopped playback, cleared queue, and left voice channel.');
    return;
  }

  if (command === 'clear') {
    const removed = player.clearQueue();
    await reply(`Cleared ${removed} queued track(s).`);
    return;
  }

  if (command === 'loop') {
    const enabled = player.toggleLoop();
    await reply(`Loop mode is now **${enabled ? 'ON' : 'OFF'}**.`);
    return;
  }

  if (command === 'volume' || command === 'vol') {
    if (!args) {
      await reply(`Current volume: **${Math.round(player.volume * 100)}%**`);
      return;
    }
    const next = player.setVolume(args);
    await reply(`Volume set to **${Math.round(next)}%**.`);
    return;
  }

  if (command === 'np' || command === 'nowplaying') {
    if (!player.current) {
      await reply('Nothing is currently playing.');
      return;
    }
    const t = player.current;
    const card = new CardBuilder()
      .setTitle('Now Playing')
      .setDescription(
        `${t.title}\nArtist: ${t.artist}\nDuration: ${formatDuration(t.duration)}\nStatus: ${
          player.paused ? 'Paused' : 'Playing'
        } | Loop: ${player.loop ? 'ON' : 'OFF'} | Autoplay: ${player.autoplay ? 'ON' : 'OFF'} | Vol: ${Math.round(
          player.volume * 100
        )}%`
      )
      .setColor('#22c55e');
    await reply({ cards: [card] });
    return;
  }

  if (command === 'queue' || command === 'q') {
    const lines = [];
    if (player.current) {
      lines.push(`Now: ${player.current.title} (${formatDuration(player.current.duration)})`);
    }
    if (player.queue.length > 0) {
      player.queue.slice(0, 10).forEach((t, i) => {
        lines.push(`${i + 1}. ${t.title} (${formatDuration(t.duration)})`);
      });
      if (player.queue.length > 10) {
        lines.push(`...and ${player.queue.length - 10} more`);
      }
    }
    if (lines.length === 0) {
      await reply(
        player.autoplay
          ? 'Queue is empty (Autoplay is ON — related song will start next).'
          : 'Queue is empty.'
      );
      return;
    }
    const card = new CardBuilder()
      .setTitle(`Music Queue${player.autoplay ? ' · Autoplay ON' : ''}`)
      .setDescription(lines.join('\n'))
      .setColor('#6366f1');
    await reply({ cards: [card] });
  }
}

agent.on('message', async (msg) => {
  try {
    if (msg.encrypted || msg.metadataOnly) return;
    if (msg.authorId && msg.authorId === agent.user?.id) return;

    const rawContent = (msg.content ?? '').trim();
    if (!rawContent.startsWith(PREFIX)) return;

    const withoutPrefix = rawContent.slice(PREFIX.length).trim();
    if (!withoutPrefix) return;

    const firstSpace = withoutPrefix.search(/\s/);
    const command = (
      firstSpace === -1 ? withoutPrefix : withoutPrefix.slice(0, firstSpace)
    ).toLowerCase();
    const args = firstSpace === -1 ? '' : withoutPrefix.slice(firstSpace).trim();

    await handleCommand({
      command,
      args,
      spaceId: msg.spaceId,
      guildId: msg.guildId,
      channelId: msg.channelId,
      userId: msg.authorId,
      reply: (payload) => msg.reply(payload),
    });
  } catch (err) {
    console.error('Failed to handle message:', err);
    try {
      await msg.reply(`Error: ${err?.message ?? 'Something went wrong.'}`);
    } catch {
      // ignore reply error
    }
  }
});

agent.on('commandExecute', async (action) => {
  try {
    const command = (action.commandName || action.triggerName || '').toLowerCase();
    if (!command) return;

    let args = '';
    if (command === 'play' || command === 'search') {
      args = action.options.getString('query') ?? '';
    } else if (command === 'join') {
      args = action.options.getString('channel_id') ?? '';
    } else if (command === 'volume') {
      const level = action.options.getInteger('level');
      args = level !== null && level !== undefined ? String(level) : '';
    }

    await handleCommand({
      command,
      args: args.trim(),
      spaceId: action.spaceId,
      guildId: action.guildId,
      channelId: action.channelId,
      userId: action.userId,
      reply: async (payload) => {
        if (!action.replied) {
          return action.reply(payload);
        }
        return agent.channels.send(action.channelId, payload);
      },
    });
  } catch (err) {
    console.error('Failed to handle slash command:', err);
    try {
      const message = `Error: ${err?.message ?? 'Something went wrong.'}`;
      if (!action.replied) {
        await action.reply({ content: message, ephemeral: true });
      } else {
        await agent.channels.send(action.channelId, message);
      }
    } catch {
      // ignore reply error
    }
  }
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    shuttingDown = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    console.log(`\nReceived ${signal}, shutting down...`);
    for (const player of players.values()) {
      await player.stop().catch(() => {});
    }
    agent.destroy?.();
    process.exit(0);
  });
}

console.log('Starting Nebron Music Bot...');
try {
  await agent.login(BOT_TOKEN);
} catch (err) {
  console.error('Initial login failed:', err?.message ?? err);
  scheduleReconnect('initial login failed');
}
