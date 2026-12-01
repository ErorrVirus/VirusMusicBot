'use strict';

const spotifyUrlInfo = require('spotify-url-info');

const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_CACHE_ENTRIES = 100;
const apiCoolingDown = () => Date.now() < _apiCooldownUntil;

let _fetchImpl = (...args) => fetch(...args);
let _sleepImpl = (ms) => new Promise(resolve => setTimeout(resolve, ms));
let _embedInfo = spotifyUrlInfo((url, options) => fetchWithTimeout(url, options, 8000));

let _apiCooldownUntil = 0;
let _cachedToken = null;
let _tokenExpiry = 0;
let _tokenInFlight = null;

const _metadataCache = new Map();
const _inFlightRequests = new Map();

function _setTestHooks({ fetchImpl, sleepImpl, embedInfo } = {}) {
    if (fetchImpl) {
        _fetchImpl = fetchImpl;
        _embedInfo = embedInfo || spotifyUrlInfo((url, options) => fetchWithTimeout(url, options, 8000));
    }
    if (sleepImpl) _sleepImpl = sleepImpl;
}

function _resetForTests() {
    _fetchImpl = (...args) => fetch(...args);
    _sleepImpl = (ms) => new Promise(resolve => setTimeout(resolve, ms));
    _embedInfo = spotifyUrlInfo((url, options) => fetchWithTimeout(url, options, 8000));
    _cachedToken = null;
    _tokenExpiry = 0;
    _tokenInFlight = null;
    _apiCooldownUntil = 0;
    _metadataCache.clear();
    _inFlightRequests.clear();
}

function getCachedMetadata(key) {
    const entry = _metadataCache.get(key);
    if (!entry) return null;
    if (Date.now() >= entry.expiresAt) {
        _metadataCache.delete(key);
        return null;
    }
    return entry.value;
}

function setCachedMetadata(key, value) {
    if (!value || !Array.isArray(value.tracks) || value.tracks.length === 0) return;
    // Keep explicitly partial metadata briefly; never promote it to complete.
    if (_metadataCache.size >= MAX_CACHE_ENTRIES) {
        const oldestKey = _metadataCache.keys().next().value;
        _metadataCache.delete(oldestKey);
    }
    _metadataCache.set(key, { value, expiresAt: Date.now() + (value.incomplete ? 30000 : CACHE_TTL_MS) });
}

function dedupeRequest(key, fn) {
    const cached = getCachedMetadata(key);
    if (cached) return Promise.resolve(cached);

    if (_inFlightRequests.has(key)) {
        return _inFlightRequests.get(key);
    }

    const promise = Promise.resolve()
        .then(fn)
        .then((res) => {
            setCachedMetadata(key, res);
            return res;
        })
        .finally(() => {
            _inFlightRequests.delete(key);
        });

    _inFlightRequests.set(key, promise);
    return promise;
}

function fetchWithTimeout(url, options = {}, timeoutMs = 10000) {
    const controller = new AbortController();
    const id = setTimeout(() => controller.abort(), timeoutMs);
    return _fetchImpl(url, { ...options, signal: controller.signal })
        .finally(() => clearTimeout(id));
}

function computeBackoffMs(attempt, retryAfterHeader = null, baseMs = 1000, maxMs = 15000) {
    const parsed = retryAfterHeader != null ? Number.parseInt(String(retryAfterHeader), 10) : NaN;
    const jitter = Math.floor(Math.random() * 350);
    if (Number.isFinite(parsed) && parsed > 0) {
        return Math.min(parsed * 1000, maxMs) + jitter;
    }
    return Math.min(baseMs * Math.pow(2, attempt), maxMs) + jitter;
}

async function getSpotifyToken(seedId, type = 'playlist', { forceRefresh = false } = {}) {
    if (!forceRefresh && _cachedToken && Date.now() < _tokenExpiry) {
        return _cachedToken;
    }

    if (_tokenInFlight) {
        return _tokenInFlight;
    }

    _tokenInFlight = (async () => {
        const clientId = process.env.SPOTIFY_CLIENT_ID;
        const clientSecret = process.env.SPOTIFY_CLIENT_SECRET;

        if (clientId && clientSecret) {
            try {
                const resp = await fetchWithTimeout('https://accounts.spotify.com/api/token', {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/x-www-form-urlencoded',
                        'Authorization': 'Basic ' + Buffer.from(`${clientId}:${clientSecret}`).toString('base64')
                    },
                    body: 'grant_type=client_credentials'
                }, 8000);

                if (resp.ok) {
                    const data = await resp.json();
                    _cachedToken = data.access_token;
                    _tokenExpiry = Date.now() + (data.expires_in * 1000) - 60000;
                    console.log('[Spotify] Got official API access token');
                    return _cachedToken;
                }
            } catch (err) {
                console.error('[Spotify] Official token fetch failed:', err.message);
            }
        }

        try {
            const embedId = seedId || '37i9dQZF1DXcBWIGoYBM5M';
            const resp = await fetchWithTimeout(
                `https://open.spotify.com/embed/${type}/${embedId}`,
                { headers: { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36' } },
                8000
            );
            const html = await resp.text();

            const tokenMatch = html.match(/"accessToken":"([^"]+)"/);
            if (!tokenMatch) throw new Error('Could not find accessToken in embed page');

            const expiryMatch = html.match(/"accessTokenExpirationTimestampMs":(\d+)/);
            const expiry = expiryMatch ? parseInt(expiryMatch[1], 10) : (Date.now() + 3600000);

            _cachedToken = tokenMatch[1];
            _tokenExpiry = expiry - 60000;
            console.log(`[Spotify] Got access token from ${type} embed page`);
            return _cachedToken;
        } catch (err) {
            console.error(`[Spotify] Failed to get token from ${type} embed page:`, err.message);
            return null;
        }
    })().finally(() => {
        _tokenInFlight = null;
    });

    return _tokenInFlight;
}

/**
 * Performs a Spotify Web API request with bounded retries, Retry-After +
 * exponential backoff + jitter for 429/5xx, and 401 token refresh.
 */
async function spotifyApiFetch(url, token, { seedId = null, type = 'playlist', maxRetries = 3 } = {}) {
    if (Date.now() < _apiCooldownUntil) return { resp: null, token, rateLimited: true };
    let activeToken = token;
    let refreshedToken = false;
    let rateLimited = false;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        if (Date.now() < _apiCooldownUntil) return { resp: null, token: activeToken, rateLimited: true };
        let resp;
        try {
            resp = await fetchWithTimeout(url, {
                headers: { 'Authorization': `Bearer ${activeToken}` }
            }, 8000);
        } catch (err) {
            if (attempt >= maxRetries) {
                return { resp: null, token: activeToken, rateLimited, error: err.message };
            }
            const waitMs = computeBackoffMs(attempt, null, 600, 8000);
            await _sleepImpl(waitMs);
            continue;
        }

        if (resp.status === 401 && !refreshedToken) {
            refreshedToken = true;
            _cachedToken = null;
            _tokenExpiry = 0;
            const nextToken = await getSpotifyToken(seedId, type, { forceRefresh: true });
            if (nextToken) {
                activeToken = nextToken;
                continue;
            }
            return { resp, token: activeToken, rateLimited };
        }

        if (resp.status === 429) {
            rateLimited = true;
            const header = resp.headers?.get?.('retry-after');
            const seconds = header == null ? NaN : Number(header);
            const dateDelay = header ? Date.parse(header) - Date.now() : NaN;
            const waitMs = Math.max(0, Number.isFinite(seconds) ? seconds * 1000 : Number.isFinite(dateDelay) ? dateDelay : 30000);
            _apiCooldownUntil = Math.max(_apiCooldownUntil, Date.now() + waitMs);
            console.warn('[Spotify] Rate limited (429); using fallback without waiting for API cooldown');
            return { resp, token: activeToken, rateLimited: true };
        }

        if (resp.status >= 500 && attempt < maxRetries) {
            const waitMs = computeBackoffMs(attempt, null, 800, 8000);
            await _sleepImpl(waitMs);
            continue;
        }

        return { resp, token: activeToken, rateLimited };
    }

    return { resp: null, token: activeToken, rateLimited };
}

async function fetchAllPlaylistPages(playlistId, token) {
    const allTracks = [];
    let offset = 0;
    const LIMIT = 100;
    const deadline = Date.now() + 60000;
    let activeToken = token;
    let totalExpected = null;
    let incomplete = false;
    let rateLimited = false;

    while (Date.now() < deadline) {
        const url = `https://api.spotify.com/v1/playlists/${playlistId}/tracks?offset=${offset}&limit=${LIMIT}&fields=total,next,items(track(name,artists(name),duration_ms,uri,is_local))`;

        const result = await spotifyApiFetch(url, activeToken, {
            seedId: playlistId,
            type: 'playlist',
            maxRetries: 3
        });
        activeToken = result.token;
        if (result.rateLimited) rateLimited = true;

        const resp = result.resp;
        if (!resp || !resp.ok) {
            const status = resp ? resp.status : 'network_error';
            console.error(`[Spotify] API error at offset ${offset}: ${status}`);
            if (offset > 0) incomplete = true;
            break;
        }

        const page = await resp.json();
        if (typeof page.total === 'number') {
            totalExpected = page.total;
        }

        const items = (page.items || [])
            .filter(item => item?.track && !item.track.is_local && item.track.name)
            .map(item => ({
                name: item.track.name,
                artist: (item.track.artists || []).map(a => a.name).join(', ')
            }));

        allTracks.push(...items);
        console.log(`[Spotify] Fetched ${allTracks.length} / ${page.total ?? '?'} tracks`);

        if (!page.next || (typeof page.total === 'number' && allTracks.length >= page.total)) {
            break;
        }
        offset += LIMIT;
        await _sleepImpl(200);
    }

    if (Date.now() >= deadline && totalExpected !== null && allTracks.length < totalExpected) {
        incomplete = true;
    }

    return { tracks: allTracks, totalExpected, incomplete, rateLimited };
}

async function getEmbedCollection(url) {
    if (typeof _embedInfo.getDetails === 'function') {
        const details = await _embedInfo.getDetails(url);
        return { data: { name: details.preview?.title }, rawTracks: details.tracks };
    }
    const [data, rawTracks] = await Promise.all([_embedInfo.getData(url), _embedInfo.getTracks(url)]);
    return { data, rawTracks };
}

async function getPlaylistTracks(playlistId) {
    return dedupeRequest(`playlist:${playlistId}`, async () => {
        try {

            const token = Date.now() < _apiCooldownUntil ? null : await getSpotifyToken(playlistId, 'playlist');
            if (token) {
                const pageRes = await fetchAllPlaylistPages(playlistId, token);

                if (pageRes.tracks.length > 0) {
                    let name = 'Spotify Playlist';
                    try {
                        const data = await _embedInfo.getData(`https://open.spotify.com/playlist/${playlistId}`);
                        name = data?.name || name;
                    } catch (e) {
                        console.warn('[Spotify] Failed to get playlist name from embed:', e.message);
                    }
                    return {
                        name,
                        tracks: pageRes.tracks,
                        totalExpected: pageRes.totalExpected ?? pageRes.tracks.length,
                        incomplete: Boolean(pageRes.incomplete)
                    };
                }
            }

            // Fallback to embed scraper (Spotify embeds truncate large playlists ~50-100 tracks)
            console.warn('[Spotify] Falling back to embed scraper');
            const url = `https://open.spotify.com/playlist/${playlistId}`;
            const { data, rawTracks } = await getEmbedCollection(url);
            const tracks = (rawTracks || []).filter(t => t && t.name);
            const isIncomplete = true;

            return {
                name: data?.name || 'Spotify Playlist',
                tracks,
                totalExpected: null,
                incomplete: isIncomplete
            };
        } catch (err) {
            console.error('[Spotify] Error fetching playlist:', err.message);
            return { name: 'Unknown Playlist', tracks: [], totalExpected: 0, incomplete: true };
        }
    });
}

async function getAlbumTracks(albumId) {
    return dedupeRequest(`album:${albumId}`, async () => {
        try {

            const token = Date.now() < _apiCooldownUntil ? null : await getSpotifyToken(albumId, 'album');
            if (token) {
                const allTracks = [];
                let offset = 0;
                const LIMIT = 50;
                let albumName = 'Unknown Album';
                let totalExpected = null;
                let incomplete = false;
                let activeToken = token;
                const deadline = Date.now() + 30000;

                while (Date.now() < deadline) {
                    const url = `https://api.spotify.com/v1/albums/${albumId}/tracks?offset=${offset}&limit=${LIMIT}`;
                    const result = await spotifyApiFetch(url, activeToken, {
                        seedId: albumId,
                        type: 'album',
                        maxRetries: 2
                    });
                    activeToken = result.token;

                    const resp = result.resp;

                    if (!resp || !resp.ok) {
                        if (offset > 0) incomplete = true;
                        break;
                    }

                    const page = await resp.json();
                    if (typeof page.total === 'number') totalExpected = page.total;

                    if (offset === 0) {
                        try {
                            const albumRes = await spotifyApiFetch(
                                `https://api.spotify.com/v1/albums/${albumId}`,
                                activeToken,
                                { seedId: albumId, type: 'album', maxRetries: 1 }
                            );
                            if (albumRes.resp && albumRes.resp.ok) {
                                const albumData = await albumRes.resp.json();
                                albumName = albumData.name ? `${albumData.name} — ${albumData.artists?.[0]?.name || ''}` : albumName;
                            }
                        } catch (e) {
                            console.warn('[Spotify] Failed to get album details from API:', e.message);
                        }
                    }

                    const items = (page.items || [])
                        .filter(t => t && t.name)
                        .map(t => ({ name: t.name, artist: (t.artists || []).map(a => a.name).join(', ') }));

                    allTracks.push(...items);
                    if (!page.next) break;
                    offset += LIMIT;
                    await _sleepImpl(150);
                }

                if (allTracks.length > 0) {
                    return {
                        name: albumName,
                        tracks: allTracks,
                        totalExpected: totalExpected ?? allTracks.length,
                        incomplete
                    };
                }
            }

            const url = `https://open.spotify.com/album/${albumId}`;
            const { data, rawTracks } = await getEmbedCollection(url);
            const tracks = (rawTracks || []).filter(t => t && t.name);
            return {
                name: data?.name ? `${data.name} — ${data.artists?.[0]?.name || ''}` : 'Unknown Album',
                tracks,
                totalExpected: null,
                incomplete: true
            };
        } catch (err) {
            console.error('[Spotify] Error fetching album:', err.message);
            return { name: 'Unknown Album', tracks: [], totalExpected: 0, incomplete: true };
        }
    });
}

async function getArtistTracks(artistId) {
    return dedupeRequest(`artist:${artistId}`, async () => {
        try {
            const token = Date.now() < _apiCooldownUntil ? null : await getSpotifyToken(artistId, 'artist');
            if (token) {
                try {
                    let artistName = 'Unknown Artist';
                    const artistRes = await spotifyApiFetch(
                        `https://api.spotify.com/v1/artists/${artistId}`,
                        token,
                        { seedId: artistId, type: 'artist', maxRetries: 2 }
                    );
                    if (artistRes.resp && artistRes.resp.ok) {
                        const artistData = await artistRes.resp.json();
                        artistName = artistData.name || artistName;
                    }

                    const tracksRes = await spotifyApiFetch(
                        `https://api.spotify.com/v1/artists/${artistId}/top-tracks?market=US`,
                        artistRes.token,
                        { seedId: artistId, type: 'artist', maxRetries: 2 }
                    );
                    if (tracksRes.resp && tracksRes.resp.ok) {
                        const tracksData = await tracksRes.resp.json();
                        const tracks = (tracksData.tracks || [])
                            .filter(t => t && t.name)
                            .map(t => ({ name: t.name, artist: (t.artists || []).map(a => a.name).join(', ') }));

                        if (tracks.length > 0) return { name: `${artistName} — Top Tracks`, tracks, incomplete: false };
                    }
                } catch (e) {
                    console.error('[Spotify] API Artist fetch error:', e.message);
                }
            }

            const url = `https://open.spotify.com/artist/${artistId}`;
            const data = await _embedInfo.getData(url);

            let tracks = [];
            if (data && data.trackList) {
                tracks = data.trackList.map(t => ({ name: t.title, artist: t.subtitle }));
            } else {
                const rawTracks = await _embedInfo.getTracks(url);
                tracks = (rawTracks || []).filter(t => t && t.name);
            }

            return {
                name: data?.name ? `${data.name} — Top Tracks` : 'Unknown Artist',
                tracks: tracks.filter(t => t && t.name),
                incomplete: false
            };
        } catch (err) {
            console.error('[Spotify] Error fetching artist:', err.message);
            return { name: 'Unknown Artist', tracks: [], incomplete: true };
        }
    });
}

async function getSingleTrack(trackId) {
    const cacheKey = `track:${trackId}`;
    const cached = getCachedMetadata(cacheKey);
    if (cached) return cached;

    try {
        const token = Date.now() < _apiCooldownUntil ? null : await getSpotifyToken(trackId, 'track');
        if (token) {
            const res = await spotifyApiFetch(
                `https://api.spotify.com/v1/tracks/${trackId}`,
                token,
                { seedId: trackId, type: 'track', maxRetries: 2 }
            );
            if (res.resp && res.resp.ok) {
                const data = await res.resp.json();
                const out = { name: data.name, artist: data.artists[0]?.name || '' };
                _metadataCache.set(cacheKey, { value: out, expiresAt: Date.now() + CACHE_TTL_MS });
                return out;
            }
        }

        const data = await _embedInfo.getData(`https://open.spotify.com/track/${trackId}`);
        const out = { name: data?.title || data?.name || '', artist: data?.subtitle || data?.artists?.[0]?.name || '' };
        if (out.name) {
            _metadataCache.set(cacheKey, { value: out, expiresAt: Date.now() + CACHE_TTL_MS });
        }
        return out;
    } catch (err) {
        console.error('[Spotify] Error fetching single track:', err.message);
        return null;
    }
}

function toSearchQuery(track) {
    const artist = track.artist || '';
    return `ytsearch:${track.name} ${artist}`.trim();
}

module.exports = {
    apiCoolingDown,
    getPlaylistTracks,
    getAlbumTracks,
    getArtistTracks,
    getSingleTrack,
    toSearchQuery,
    _setTestHooks,
    _resetForTests
};
