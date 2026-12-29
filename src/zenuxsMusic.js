const DEFAULT_BASE_URL = 'https://music.zenuxs.in/api/v1';

export class ZenuxsMusicClient {
  constructor({ apiKey, baseUrl = DEFAULT_BASE_URL } = {}) {
    if (!apiKey) {
      throw new Error('ZENUXS_MUSIC_API_KEY is required');
    }
    this.apiKey = apiKey.trim();
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  headers() {
    return {
      'x-api-key': this.apiKey,
      Accept: 'application/json',
    };
  }

  async requestJson(path, retries = 2) {
    let lastErr;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const res = await fetch(`${this.baseUrl}${path}`, {
          headers: this.headers(),
        });
        if (!res.ok) {
          const body = await res.text().catch(() => '');
          throw new Error(`Zenuxs Music API ${res.status}: ${body || res.statusText}`);
        }
        return res.json();
      } catch (err) {
        lastErr = err;
        const isTransient = err instanceof TypeError || /fetch failed|timeout|ECONNRESET/i.test(String(err?.message ?? err));
        if (!isTransient || attempt === retries) {
          throw err;
        }
        await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
      }
    }
    throw lastErr;
  }

  async search(query, limit = 5) {
    const params = new URLSearchParams({
      q: query.trim(),
      limit: String(Math.max(1, Math.min(20, limit))),
    });
    const data = await this.requestJson(`/search?${params.toString()}`);
    return Array.isArray(data?.songs) ? data.songs : [];
  }

  async getTop(limit = 10) {
    const params = new URLSearchParams({
      limit: String(Math.max(1, Math.min(20, limit))),
    });
    const data = await this.requestJson(`/top?${params.toString()}`);
    return Array.isArray(data?.songs) ? data.songs : [];
  }

  async getRelated(youtubeId, { limit = 10, title = "", artist = "", exclude = [], excludeTitles = [] } = {}) {
    const params = new URLSearchParams({
      limit: String(Math.max(1, Math.min(20, limit))),
    });
    if (title) params.set("title", title);
    if (artist) params.set("artist", artist);
    const excludeList = Array.isArray(exclude) ? exclude.filter(Boolean) : [];
    if (excludeList.length > 0) params.set("exclude", excludeList.join(","));
    const excludedTitleList = Array.isArray(excludeTitles) ? excludeTitles.filter(Boolean).slice(-25) : [];
    if (excludedTitleList.length > 0) params.set("excludeTitles", excludedTitleList.join("|"));
    const data = await this.requestJson(`/songs/${encodeURIComponent(youtubeId)}/related?${params.toString()}`);
    return Array.isArray(data?.songs) ? data.songs : [];
  }

  async getSong(youtubeId) {
    return this.requestJson(`/songs/${encodeURIComponent(youtubeId)}`);
  }

  async getUsage() {
    return this.requestJson('/usage');
  }

  getStreamUrl(youtubeId, seekSeconds = 0) {
    const url = new URL(`${this.baseUrl}/songs/${encodeURIComponent(youtubeId)}/stream`);
    if (seekSeconds > 0) {
      url.searchParams.set('t', String(Math.floor(seekSeconds)));
    }
    // Passed via query string as documented so FFmpeg can stream directly without custom header quirks
    url.searchParams.set('api_key', this.apiKey);
    return url.toString();
  }
}

export function formatDuration(seconds) {
  const total = Number(seconds);
  if (!Number.isFinite(total) || total <= 0) return '0:00';
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = Math.floor(total % 60);
  const mm = hrs > 0 ? String(mins).padStart(2, '0') : String(mins);
  const ss = String(secs).padStart(2, '0');
  return hrs > 0 ? `${hrs}:${mm}:${ss}` : `${mm}:${ss}`;
}
