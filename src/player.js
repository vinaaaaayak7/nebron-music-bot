import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { existsSync } from 'node:fs';
import ffmpegStaticPath from 'ffmpeg-static';

const ffmpegPath = process.env.FFMPEG_PATH?.trim() || (existsSync('/usr/bin/ffmpeg') ? '/usr/bin/ffmpeg' : ffmpegStaticPath);
import { CardBuilder } from 'nebron-bot-sdk';
import { formatDuration } from './zenuxsMusic.js';

const SAMPLE_RATE = 48_000;
const CHANNELS = 2;
const BYTES_PER_SAMPLE = 2;
const FRAME_MS = 20;
const FRAME_SIZE_BYTES = (SAMPLE_RATE * CHANNELS * BYTES_PER_SAMPLE * FRAME_MS) / 1000; // 3840
// Batch 5 x 20ms = 100ms per captureFrame() call to eliminate per-frame FFI/event-loop
// overhead that previously pushed audio at ~0.858x real time (causing constant stuttering).
const CHUNK_MS = 100;
const CHUNK_SIZE_BYTES = (SAMPLE_RATE * CHANNELS * BYTES_PER_SAMPLE * CHUNK_MS) / 1000; // 19200
// Pre-buffer 600ms of PCM from FFmpeg before starting playback.
const PREBUFFER_BYTES = CHUNK_SIZE_BYTES * 6;

function buildProgressBar(elapsedSec, totalSec, size = 14) {
  if (!totalSec || totalSec <= 0) return '▬▬▬▬▬▬▬▬▬▬▬▬▬▬';
  const ratio = Math.max(0, Math.min(1, elapsedSec / totalSec));
  const pos = Math.round(ratio * size);
  const left = '━'.repeat(pos);
  const right = '─'.repeat(Math.max(0, size - pos));
  return `${left}●${right}`;
}

/**
 * Per-space music player that streams Zenuxs MP3 audio through FFmpeg
 * into 48kHz stereo 16-bit LE PCM frames paced at 20ms intervals for
 * nebron-bot-sdk's LiveKit VoiceAudioStream.
 */
export class MusicPlayer {
  constructor({ agent, musicClient, spaceId, channelId, textChannelId }) {
    this.agent = agent;
    this.musicClient = musicClient;
    this.spaceId = spaceId;
    this.voiceChannelId = channelId;
    this.textChannelId = textChannelId;

    this.connection = null;
    this.queue = [];
    this.current = null;
    this.volume = 1.0;
    this.paused = false;
    this.loop = false;
    this.autoplay = false;
    this.lastTrack = null;
    this.playedIds = new Set();
    this.playedTitles = [];

    this.ffmpeg = null;
    this.playing = false;
    this.skipRequested = false;
    this.stopped = false;
    this.playEpoch = 0;
  }

  async ensureConnected(voiceChannelId = this.voiceChannelId) {
    if (this.connection?.connected && this.voiceChannelId === voiceChannelId) {
      return this.connection;
    }

    if (this.connection?.connected) {
      await this.connection.leave().catch(() => {});
      this.connection = null;
    }

    this.voiceChannelId = voiceChannelId;
    console.log('[Voice] Joining channel:', {
      voiceChannelId,
      spaceId: this.spaceId,
    });
    const conn = await this.agent.voice.join(voiceChannelId, {
      spaceId: this.spaceId,
      selfMute: false,
      selfDeaf: true,
      connectLiveKit: true,
    });

    console.log('[Voice] Connected:', {
      channelId: conn.channelId,
      roomName: conn.roomName,
      livekitUrl: conn.livekitUrl,
      livekitConnected: conn.livekitConnected,
      canSpeak: conn.canSpeak,
      selfMute: conn.selfMute,
    });

    if (!conn.livekitConnected) {
      console.warn(
        `[Voice] Joined channel ${voiceChannelId}, but LiveKit WebRTC did not connect (check server LiveKit config).`
      );
    }

    // Notify server once per stream session that the bot is about to stream audio
    await this.agent.rest
      .request('POST', `/channels/${encodeURIComponent(voiceChannelId)}/voice/speak`, {
        type: 'stream',
      })
      .catch(() => {});

    conn.once('close', () => {
      if (this.connection === conn) {
        this.connection = null;
        this.killFfmpeg();
      }
    });

    this.connection = conn;
    return conn;
  }

  enqueue(track) {
    this.queue.push(track);
    if (!this.playing) {
      this.stopped = false;
      void this.processQueue();
    }
  }

  setVolume(percent) {
    const clamped = Math.max(0, Math.min(200, Number(percent)));
    if (!Number.isFinite(clamped)) return this.volume;
    this.volume = clamped / 100;
    return clamped;
  }

  pause() {
    if (!this.current || this.paused) return false;
    this.paused = true;
    return true;
  }

  resume() {
    if (!this.current || !this.paused) return false;
    this.paused = false;
    return true;
  }

  skip() {
    if (!this.current) return false;
    this.skipRequested = true;
    this.paused = false;
    this.killFfmpeg();
    return true;
  }

  async stop() {
    this.stopped = true;
    this.paused = false;
    this.skipRequested = true;
    this.queue = [];
    this.current = null;
    this.playEpoch += 1;
    this.killFfmpeg();
    if (this.connection?.connected) {
      await this.connection.leave().catch(() => {});
      this.connection = null;
    }
  }

  toggleLoop() {
    this.loop = !this.loop;
    return this.loop;
  }

  toggleAutoplay() {
    this.autoplay = !this.autoplay;
    return this.autoplay;
  }

  rememberPlayed(youtubeId, title = "") {
    if (youtubeId) {
      this.playedIds.add(youtubeId);
      if (this.playedIds.size > 50) {
        const oldest = this.playedIds.values().next().value;
        this.playedIds.delete(oldest);
      }
    }
    if (title) {
      const clean = String(title).replace(/\([^)]*\)|\[[^\]]*\]/g, " ").split("|")[0].trim();
      if (clean && !this.playedTitles.includes(clean)) {
        this.playedTitles.push(clean);
        if (this.playedTitles.length > 30) this.playedTitles.shift();
      }
    }
  }

  async findRelatedTrack(seedTrack) {
    if (!seedTrack) return null;

    // Primary: Zenuxs Music Developer Portal /songs/:youtubeId/related API
    if (seedTrack.youtubeId && typeof this.musicClient.getRelated === "function") {
      try {
        const exclude = Array.from(this.playedIds);
        if (!exclude.includes(seedTrack.youtubeId)) exclude.push(seedTrack.youtubeId);
        const related = await this.musicClient.getRelated(seedTrack.youtubeId, {
          limit: 10,
          title: seedTrack.title || "",
          artist: seedTrack.artist || "",
          exclude,
          excludeTitles: this.playedTitles,
        });
        const fresh = related.filter(
          (s) => s?.youtubeId && !this.playedIds.has(s.youtubeId) && s.youtubeId !== seedTrack.youtubeId
        );
        if (fresh.length > 0) {
          const pick = fresh[0];
          return {
            youtubeId: pick.youtubeId,
            title: pick.title,
            artist: pick.artist || "Unknown Artist",
            duration: pick.duration || 0,
            thumbnail: pick.thumbnail || null,
            requestedBy: "autoplay",
            isAutoplay: true,
          };
        }
      } catch (err) {
        console.warn("[Autoplay] /related API failed, falling back to search:", err?.message ?? err);
      }
    }

    // Fallback: keyword search if /related returned no fresh songs or errored
    const artist = (seedTrack.artist ?? "").replace(/[-–|].*$/, "").trim();
    const cleanTitle = (seedTrack.title ?? "")
      .replace(/\(.*?\)|\[.*?\]/g, "")
      .replace(/official|video|lyrics|audio|mv|hd|4k/gi, "")
      .trim();

    const queries = [];
    if (artist && artist.toLowerCase() !== "unknown artist") {
      queries.push(`${artist} similar songs`);
      queries.push(`${artist} best songs`);
    }
    if (cleanTitle) {
      queries.push(`${cleanTitle} mix`);
    }
    if (queries.length === 0) {
      queries.push("trending songs");
    }

    for (const q of queries) {
      try {
        const results = await this.musicClient.search(q, 10);
        const fresh = results.filter(
          (s) => s?.youtubeId && !this.playedIds.has(s.youtubeId) && s.youtubeId !== seedTrack.youtubeId
        );
        if (fresh.length > 0) {
          const pool = fresh.slice(0, Math.min(5, fresh.length));
          const pick = pool[Math.floor(Math.random() * pool.length)];
          return {
            youtubeId: pick.youtubeId,
            title: pick.title,
            artist: pick.artist || "Unknown Artist",
            duration: pick.duration || 0,
            thumbnail: pick.thumbnail || null,
            requestedBy: "autoplay",
            isAutoplay: true,
          };
        }
      } catch (err) {
        console.warn(`[Autoplay] Search failed for "${q}":`, err?.message ?? err);
      }
    }
    return null;
  }

  clearQueue() {
    const count = this.queue.length;
    this.queue = [];
    return count;
  }

  killFfmpeg() {
    if (this.ffmpeg && !this.ffmpeg.killed) {
      try {
        this.ffmpeg.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
    this.ffmpeg = null;
  }

  scalePcm(frame) {
    if (this.volume === 1.0) return frame;
    const out = Buffer.allocUnsafe(frame.byteLength);
    for (let i = 0; i < frame.byteLength; i += 2) {
      const scaled = Math.round(frame.readInt16LE(i) * this.volume);
      out.writeInt16LE(Math.max(-32768, Math.min(32767, scaled)), i);
    }
    return out;
  }

  buildTrackCard(track, { title = 'Now Playing', color = '#22c55e', status = 'Playing', elapsedSec = 0, error = null } = {}) {
    const lines = [
      track.title,
      `Artist: ${track.artist || 'Unknown Artist'}`,
    ];
    if (error) {
      lines.push(`Error: ${error}`);
    } else if (title === 'Loading Track') {
      lines.push(`Duration: ${formatDuration(track.duration)}`);
      lines.push('Status: Connecting & buffering...');
    } else if (title === 'Finished' || title === 'Skipped') {
      lines.push(`Duration: ${formatDuration(track.duration)}`);
      lines.push(`Status: ${status}`);
    } else {
      const bar = buildProgressBar(elapsedSec, track.duration);
      lines.push(`${formatDuration(elapsedSec)} ${bar} ${formatDuration(track.duration)}`);
      lines.push(
        `Status: ${status} | Loop: ${this.loop ? 'ON' : 'OFF'} | Autoplay: ${this.autoplay ? 'ON' : 'OFF'} | Vol: ${Math.round(this.volume * 100)}%`
      );
    }
    return new CardBuilder()
      .setTitle(title)
      .setDescription(lines.join('\n'))
      .setColor(color);
  }

  async updateStatusMessage(track, options) {
    const card = this.buildTrackCard(track, options);
    if (track.statusMsg && typeof track.statusMsg.edit === 'function') {
      try {
        await track.statusMsg.edit({ cards: [card] });
        return;
      } catch (err) {
        console.warn('[Player] statusMsg.edit failed:', err?.message ?? err);
      }
    }
    if (this.textChannelId) {
      try {
        track.statusMsg = await this.agent.channels.send(this.textChannelId, { cards: [card] });
      } catch {
        // ignore send error
      }
    }
  }

  async sendNotice(text) {
    if (!this.textChannelId) return;
    await this.agent.channels.send(this.textChannelId, text).catch(() => {});
  }

  async processQueue() {
    if (this.playing) return;
    this.playing = true;
    const epoch = ++this.playEpoch;

    try {
      while (!this.stopped && this.playEpoch === epoch) {
        if (this.queue.length === 0) {
          if (this.autoplay && this.lastTrack && this.connection?.connected) {
            const related = await this.findRelatedTrack(this.lastTrack);
            if (!related || this.stopped || this.playEpoch !== epoch) {
              if (!this.stopped) {
                await this.sendNotice('Autoplay could not find another related song.');
              }
              break;
            }
            console.log(`[Autoplay] Queued related track: "${related.title}" (seed="${this.lastTrack.title}")`);
            this.queue.push(related);
          } else {
            break;
          }
        }

        const track = this.queue.shift();
        this.current = track;
        this.lastTrack = track;
        this.rememberPlayed(track.youtubeId, track.title);
        this.skipRequested = false;
        this.paused = false;

        try {
          await this.streamTrack(track, epoch);
          if (!this.stopped && this.playEpoch === epoch) {
            await this.updateStatusMessage(track, {
              title: this.skipRequested ? 'Skipped' : 'Finished',
              color: this.skipRequested ? '#f59e0b' : '#64748b',
              status: this.skipRequested ? 'Skipped' : 'Ended',
            });
          }
        } catch (err) {
          console.error(`[Player] Error playing "${track.title}":`, err?.message ?? err);
          await this.updateStatusMessage(track, {
            title: 'Failed to Play',
            color: '#ef4444',
            error: err?.message ?? 'Unknown error',
          });
        }

        if (this.loop && !this.stopped && !this.skipRequested && this.playEpoch === epoch) {
          this.queue.unshift(track);
        }
      }
    } finally {
      if (this.playEpoch === epoch) {
        this.playing = false;
        this.current = null;
        this.paused = false;
        this.killFfmpeg();
      }
    }
  }

  async streamTrack(track, epoch) {
    const conn = await this.ensureConnected(this.voiceChannelId);
    const streamUrl = this.musicClient.getStreamUrl(track.youtubeId, track.seekSeconds ?? 0);

    await this.updateStatusMessage(track, {
      title: 'Loading Track',
      color: '#18a8ff',
      status: 'Buffering...',
    });

    if (!ffmpegPath) {
      throw new Error('FFmpeg binary not found. Install ffmpeg-static.');
    }

    const args = [
      '-reconnect', '1',
      '-reconnect_streamed', '1',
      '-reconnect_delay_max', '5',
      '-probesize', '65536',
      '-analyzeduration', '1000000',
      '-i', streamUrl,
      '-vn',
      '-f', 's16le',
      '-ar', String(SAMPLE_RATE),
      '-ac', String(CHANNELS),
      'pipe:1',
    ];

    const proc = spawn(ffmpegPath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.ffmpeg = proc;

    let stderrTail = '';
    proc.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-600);
    });

    const exitPromise = new Promise((resolve) => {
      proc.once('close', (code, signal) => resolve({ code, signal }));
      proc.once('error', (err) => resolve({ code: -1, signal: null, err }));
    });

    let remainder = Buffer.alloc(0);
    let nextFrameAt = Date.now();
    let chunksSent = 0;
    let started = false;

    const sendPcmChunk = async (rawChunk) => {
      const pcmChunk = this.scalePcm(rawChunk);
      if (conn.livekitAudioSource && conn.livekitFactory && !conn.selfMute) {
        // Fast native memcpy into an owned aligned ArrayBuffer (no per-sample JS loop)
        const owned = new Uint8Array(pcmChunk.byteLength);
        owned.set(pcmChunk);
        const samples = new Int16Array(owned.buffer, 0, pcmChunk.byteLength >> 1);
        const lkFrame = conn.livekitFactory(samples);
        await conn.livekitAudioSource.captureFrame(lkFrame);
        conn.bytesSent += pcmChunk.byteLength;
      } else if (typeof conn.writePCMAsync === 'function') {
        await conn.writePCMAsync(pcmChunk);
      } else {
        conn.writePCM(pcmChunk);
        nextFrameAt += CHUNK_MS;
        const waitMs = nextFrameAt - Date.now();
        if (waitMs > 0) {
          await delay(waitMs);
        } else if (waitMs < -200) {
          nextFrameAt = Date.now();
        }
      }

      chunksSent += 1;
      const elapsedSec = Math.floor((chunksSent * CHUNK_MS) / 1000);
      if (chunksSent === 1) {
        console.log(`[Player] First ${CHUNK_MS}ms PCM chunk sent for "${track.title}" (room=${conn.roomName})`);
        void this.updateStatusMessage(track, {
          title: 'Now Playing',
          color: '#22c55e',
          status: 'Playing',
          elapsedSec: 0,
        });
      } else if (chunksSent % 150 === 0) {
        // Log and edit card every 15s (150 * 100ms)
        console.log(`[Player] Streaming "${track.title}": ${elapsedSec}s`);
        void this.updateStatusMessage(track, {
          title: 'Now Playing',
          color: '#22c55e',
          status: this.paused ? 'Paused' : 'Playing',
          elapsedSec,
        });
      }
    };

    try {
      for await (const chunk of proc.stdout) {
        if (this.stopped || this.skipRequested || this.playEpoch !== epoch || !conn.connected) {
          break;
        }

        remainder = remainder.byteLength > 0 ? Buffer.concat([remainder, chunk]) : chunk;

        if (!started && remainder.byteLength < PREBUFFER_BYTES) {
          continue;
        }
        started = true;

        while (remainder.byteLength >= CHUNK_SIZE_BYTES) {
          if (this.stopped || this.skipRequested || this.playEpoch !== epoch || !conn.connected) {
            break;
          }

          while (this.paused && !this.stopped && !this.skipRequested && this.playEpoch === epoch) {
            await delay(50);
            nextFrameAt = Date.now();
          }

          if (this.stopped || this.skipRequested || this.playEpoch !== epoch || !conn.connected) {
            break;
          }

          const slice = remainder.subarray(0, CHUNK_SIZE_BYTES);
          remainder = remainder.subarray(CHUNK_SIZE_BYTES);

          try {
            await sendPcmChunk(slice);
          } catch (err) {
            console.warn('[Player] captureFrame/writePCM error:', err?.message ?? err);
            break;
          }

          // Prevent unbounded RAM growth in nebron-bot-sdk's internal outgoingQueue
          if (Array.isArray(conn.outgoingQueue) && conn.outgoingQueue.length > 50) {
            conn.outgoingQueue.length = 0;
          }
        }
      }

      if (
        !this.stopped &&
        !this.skipRequested &&
        this.playEpoch === epoch &&
        remainder.byteLength >= FRAME_SIZE_BYTES &&
        conn.connected
      ) {
        const usable = remainder.byteLength - (remainder.byteLength % FRAME_SIZE_BYTES);
        await sendPcmChunk(remainder.subarray(0, usable)).catch(() => {});
      }
    } finally {
      this.killFfmpeg();
      const { code, signal, err } = await exitPromise;
      if (
        (signal || (code && code !== 0)) &&
        !this.stopped &&
        !this.skipRequested &&
        this.playEpoch === epoch
      ) {
        const reason = signal ? `signal ${signal}` : (err?.message || `code ${code}`);
        throw new Error(`FFmpeg exited with ${reason}: ${stderrTail.trim() || 'stream error'}`);
      }
    }
  }
}
