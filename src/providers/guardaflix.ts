import { CookieJar } from 'tough-cookie';
import * as crypto from 'crypto';
import { Stream } from 'stremio-addon-sdk';
import { buildUnifiedStreamName, providerLabel } from '../utils/unifiedNames';
import * as cheerio from 'cheerio';
import { fetch, ProxyAgent, Response } from 'undici';
import { getDomain } from '../utils/domains';
import { getAddonBaseUrl } from '../utils/addonBase';
import { extractAbyssSource, isAbyssPlayerUrl, buildAbyssProxyUrl } from '../extractors/abyss';

// Config constants - dynamic domain from domains.json
const getTargetDomain = () => `https://${getDomain('guardaflix') || 'guardaplay.bar'}`;

const jar = new CookieJar();

const SHARED_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'it-IT,it;q=0.9,en-US;q=0.7,en;q=0.6',
};

/**
 * Get a proxied URL from a list of Cloudflare Worker proxies
 * Supports rotation/failover
 */
function getWorkerUrls(): string[] {
    const raw = process.env.CF_PROXY;
    if (!raw) return [];
    return raw.split(',').map(u => u.trim().replace(/,$/, '').trim()).filter(u => u.length > 0);
}

function getProxiedUrl(targetUrl: string, workerUrl: string, referer?: string): string {
    const separator = workerUrl.includes('?') ? '&' : '?';
    let finalUrl = `${workerUrl}${separator}url=${encodeURIComponent(targetUrl)}`;
    if (referer) {
        finalUrl += `&h=referer:${encodeURIComponent(referer)}`;
    }
    return finalUrl;
}

// Helper for fetch with timeout
async function fetchWithTimeout(url: string, options: any = {}, timeoutMs: number = 10000): Promise<Response> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
        // @ts-ignore
        const response = await fetch(url, {
            ...options,
            signal: controller.signal
        });
        return response;
    } finally {
        clearTimeout(timeoutId);
    }
}

// Helper to fetch with cookies
async function fetchWithCookies(url: string, options: any = {}, timeoutMs: number = 10000, dispatcher?: any): Promise<{ data: string; status: number; headers: any }> {
    const cookieString = await jar.getCookieString(url);
    const headers = {
        ...SHARED_HEADERS,
        ...options.headers,
        'Cookie': cookieString
    };

    const fetchOpts: any = { ...options, headers };
    if (dispatcher) fetchOpts.dispatcher = dispatcher;

    const response = await fetchWithTimeout(url, fetchOpts, timeoutMs);

    // Handle Set-Cookie
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) {
        try {
            if (Array.isArray(setCookie)) {
                for (const c of setCookie) await jar.setCookie(c, url);
            } else {
                await jar.setCookie(setCookie, url);
            }
        } catch (e) { console.error('[Guardaflix] Cookie error:', e); }
    }

    const text = await response.text();
    return {
        data: text,
        status: response.status,
        headers: response.headers
    };
}

// Helper to fetch with bypass (Direct -> CF_PROXY -> Warp)
async function fetchWithBypass(url: string, options: any = {}): Promise<{ data: string; status: number; headers: any }> {
    const workers = getWorkerUrls();
    const PROXY = process.env.PROXY;

    try {
        // 1. Try direct fetch (Fastest)
        const res = await fetchWithCookies(url, options, 2000);
        if (res.status === 403 || res.status === 400) {
            throw Object.assign(new Error(`HTTP ${res.status}`), { response: { status: res.status } });
        }
        return res;
    } catch (e: any) {
        const status = e.response?.status;
        const isBlock = status === 403 || status === 400;
        const isTimeout = e.code === 'ABORT_ERR' || e.name === 'AbortError' || e.code === 'UND_ERR_ABORTED' || e.message?.includes('abort');
        const isNetwork = !e.response;

        if (isBlock || isTimeout || isNetwork) {
            
            console.log(`[Guardaflix] Blocked or timeout on ${url} (${status || e.code || 'TIMEOUT'}), trying bypass...`);

            // 2. PROXY (priority)
            if (PROXY) {
                console.log(`[Guardaflix] Trying PROXY for ${url}...`);
                try {
                    const proxyAgent = new ProxyAgent(PROXY);
                    const proxyRes = await fetchWithCookies(url, {
                        ...options,
                        headers: {
                            ...SHARED_HEADERS,
                            ...options.headers,
                            'Origin': getTargetDomain(),
                            'Referer': `${getTargetDomain()}/`
                        }
                    }, 8000, proxyAgent);
                    console.log(`[Guardaflix] PROXY bypass success for ${url}`);
                    return proxyRes;
                } catch (err: any) {
                    console.warn(`[Guardaflix] PROXY bypass failed for ${url}: ${err.message}`);
                }
            }

            // 3. CF_PROXY Workers (fallback, with Rotation)
            if (workers.length > 0) {
                const startIndex = Math.floor(Math.random() * workers.length);
                
                for (let i = 0; i < workers.length; i++) {
                    const workerIndex = (startIndex + i) % workers.length;
                    const workerUrl = workers[workerIndex];
                    
                    console.log(`[Guardaflix] Trying CF Worker #${workerIndex + 1} for ${url}...`);
                    try {
                        const cfProxiedUrl = getProxiedUrl(url, workerUrl, options.headers?.['Referer']);
                        const cfRes = await fetchWithCookies(cfProxiedUrl, options, 8000);
                        console.log(`[Guardaflix] CF Worker #${workerIndex + 1} success for ${url}`);
                        return cfRes;
                    } catch (cfErr: any) {
                        console.error(`[Guardaflix] CF Worker #${workerIndex + 1} failed for ${url}: ${cfErr.message}`);
                    }
                }
            }
        }
        throw e;
    }
}

// --- UQLOAD VIA MFP (EasyProxy) ---
function buildUqloadMfpStream(uqloadUrl: string, mfpUrl: string, mfpPsw?: string, isSub: boolean = false): Stream {
    const extractorUrl = `${mfpUrl.replace(/\/+$/, '')}/extractor/video`;
    const params = new URLSearchParams();
    params.append('host', 'Uqload');
    params.append('d', uqloadUrl);
    params.append('redirect_stream', 'true');
    if (mfpPsw) params.append('api_password', mfpPsw);

    const finalUrl = `${extractorUrl}?${params.toString()}`;
    console.log(`[Guardaflix] Uqload via MFP: ${finalUrl}`);

    return {
        name: providerLabel('guardaflix'),
        title: buildUnifiedStreamName({
            baseTitle: 'Uqload',
            isSub: isSub,
            proxyOn: true,
            provider: 'guardaflix',
            playerName: 'Uqload',
            hideProviderInTitle: true
        }),
        url: finalUrl,
        behaviorHints: {
            notWebReady: true
        }
    };
}

// --- LOADM EXTRACTOR ---
const KEY = Buffer.from('kiemtienmua911ca', 'utf-8');
const IV = Buffer.from('1234567890oiuytr', 'utf-8');

async function extractLoadM(playerUrl: string, referer: string, isSub: boolean = false): Promise<Stream | null> {
    try {
        const parts = playerUrl.split('#');
        const id = parts[1];
        const playerDomain = new URL(playerUrl).origin;

        // New resolver first (the current frontend uses /api/public/resolve).
        let resolvedUrl: string | null = null;
        if (id) {
            try {
                const resolveResponse = await fetchWithBypass(`${playerDomain}/api/public/resolve?file1=${encodeURIComponent(id)}`, {
                    headers: {
                        'Accept': 'application/json',
                        'Referer': `${playerDomain}/`,
                        'Origin': playerDomain,
                    },
                    responseType: 'json'
                });
                const resolved = typeof resolveResponse?.data === 'string'
                    ? JSON.parse(resolveResponse.data)
                    : resolveResponse?.data;
                resolvedUrl = String(resolved?.url || '').trim() || null;
            } catch {
                resolvedUrl = null;
            }
        }

        if (resolvedUrl) {
            return {
                name: providerLabel('guardaflix'),
                title: buildUnifiedStreamName({
                    baseTitle: 'Stream',
                    isSub: isSub,
                    proxyOn: false,
                    provider: 'guardaflix',
                    playerName: 'LoadM',
                    hideProviderInTitle: true
                }),
                url: resolvedUrl,
                behaviorHints: {
                    notWebReady: true,
                    proxyHeaders: {
                        request: {
                            "Referer": playerUrl,
                            "Origin": playerDomain,
                            "User-Agent": SHARED_HEADERS['User-Agent']
                        }
                    }
                }
            };
        }

        const apiUrl = `${playerDomain}/api/v1/video?id=${id}&w=2560&h=1440&r=${encodeURIComponent(referer)}`;

        const response = await fetchWithBypass(apiUrl, {
            headers: { 'Referer': playerUrl }
        });

        const hexData = String(response?.data ?? '');
        if (response?.status && response.status !== 200) return null;
        if (/^\s*</.test(hexData)) return null;
        const cleanHex = hexData.replace(/[^0-9a-fA-F]/g, '');
        if (!cleanHex || cleanHex.length === 0) return null;

        const encryptedBytes = Buffer.from(cleanHex, 'hex');
        const decipher = crypto.createDecipheriv('aes-128-cbc', KEY, IV);
        decipher.setAutoPadding(false);

        let decrypted = Buffer.concat([decipher.update(encryptedBytes), decipher.final()]);
        const padLen = decrypted[decrypted.length - 1];
        if (padLen >= 1 && padLen <= 16) {
            decrypted = decrypted.subarray(0, decrypted.length - padLen);
        }

        const jsonStr = decrypted.toString('utf-8');
        const data = JSON.parse(jsonStr);
        const hls = data['cf'];
        const title = data['title'] || 'Stream';

        if (hls) {
            let finalUrl = hls;

            return {
                name: providerLabel('guardaflix'),
                title: buildUnifiedStreamName({
                    baseTitle: title,
                    isSub: isSub,
                    proxyOn: false,
                    provider: 'guardaflix',
                    playerName: 'LoadM',
                    hideProviderInTitle: true
                }),
                url: finalUrl,
                behaviorHints: {
                    notWebReady: true,
                    proxyHeaders: {
                        request: {
                            "Referer": playerUrl,
                            "Origin": playerDomain,
                            "User-Agent": SHARED_HEADERS['User-Agent']
                        }
                    }
                }
            };
        }
    } catch (e) {
        console.error(`[Guardaflix] LoadM extraction failed: ${e}`);
    }
    return null;
}

// --- ABYSS / MLOAD EXTRACTOR ---
async function extractAbyssStream(playerUrl: string, pageUrl: string, isSub: boolean = false): Promise<Stream | null> {
    const source = await extractAbyssSource(playerUrl, pageUrl);
    if (!source) return null;

    // Abyss never exposes a directly playable MP4: the source is encrypted
    // and only served as 2 MiB chunks. Route it through the addon's range proxy.
    const isSegmented = source.kind === 'segmented' && !!source.info;
    const streamUrl = isSegmented
        ? buildAbyssProxyUrl(source.info!, getAddonBaseUrl())
        : source.url;
    if (!streamUrl) return null;

    return {
        name: providerLabel('guardaflix'),
        title: buildUnifiedStreamName({
            baseTitle: source.quality || 'Stream',
            isSub: isSub,
            proxyOn: isSegmented,
            provider: 'guardaflix',
            playerName: 'Abyss',
            hideProviderInTitle: true
        }),
        url: streamUrl,
        behaviorHints: isSegmented
            ? { notWebReady: true }
            : {
                notWebReady: true,
                proxyHeaders: {
                    request: {
                        "Referer": `${source.origin}/`,
                        "Origin": source.origin,
                        "User-Agent": SHARED_HEADERS['User-Agent']
                    }
                }
            }
    };
}

// --- SEARCH & SCRAPE ---

function normalizeSearchText(value: string): string {
    return String(value || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
}

function extractSlugFromHref(href: string): string {
    const match = href.match(/\/(?:movies|film)\/([^/?#]+)/i);
    return match ? normalizeSearchText(decodeURIComponent(match[1])) : '';
}

async function searchGuardaflix(query: string, year: string): Promise<string | null> {
    try {
        // Usa ricerca diretta /?s=
        const searchUrl = `${getTargetDomain()}/?s=${encodeURIComponent(query)}`;
        console.log('[Guardaflix] Direct search:', searchUrl);

        const res = await fetchWithBypass(searchUrl);
        console.log('[GF][Direct] search html length', res.data.length);

        const $ = cheerio.load(res.data);

        // Normalizza query per matching
        const queryNorm = normalizeSearchText(query);
        const queryTokens = queryNorm.split(' ').filter(Boolean);

        // Cerca tutti i link che potrebbero essere risultati film.
        // Gli anchor di questa ricerca sono vuoti: titolo e anno stanno nella card.
        const allLinks: { href: string, text: string, year: string }[] = [];
        $('a[href*="/movies/"], a[href*="/film/"]').each((_, el) => {
            const href = $(el).attr('href');
            if (!href || href === '#') return;
            // Filtra link generici
            if (/\/movies?\/?$/i.test(href) || /\/film\/?$/i.test(href)) return;
            if (!/\/(?:movies|film)\/[a-z0-9-]+/i.test(href)) return;

            const card = $(el).closest('article, .post, li, div');
            const text = String(
                $(el).attr('title')
                || card.find('.entry-title').first().text()
                || $(el).text()
                || ''
            ).replace(/\s+/g, ' ').trim();
            const cardYear = String(card.find('.year').first().text() || '').match(/\b(19|20)\d{2}\b/)?.[0] || '';

            const absoluteHref = href.startsWith('http') ? href : `${getTargetDomain()}${href}`;
            allLinks.push({ href: absoluteHref, text, year: cardYear });
        });

        console.log('[Guardaflix] Found', allLinks.length, 'candidate links');

        // Assegna un punteggio ai risultati: match esatti di titolo/slug prima,
        // poi match per token. Evita falsi positivi da sottostringhe
        // (es. "Barbie" dentro "barbiere").
        const containsAllTokens = (tokens: string[]) =>
            queryTokens.length > 0 && queryTokens.every(token => tokens.includes(token));

        let best: { href: string, score: number } | null = null;
        for (const { href, text, year: cardYear } of allLinks) {
            const titleNorm = normalizeSearchText(text);
            const titleTokens = titleNorm.split(' ').filter(Boolean);
            const slugNorm = extractSlugFromHref(href);
            const slugTokens = slugNorm.split(' ').filter(Boolean);

            let score = 0;
            if (titleNorm === queryNorm) score += 100;
            else if (queryNorm && titleNorm.startsWith(`${queryNorm} `)) score += 70;
            else if (containsAllTokens(titleTokens)) score += 50;

            if (slugNorm === queryNorm) score += 80;
            else if (queryNorm && slugNorm.startsWith(`${queryNorm} `)) score += 60;
            else if (containsAllTokens(slugTokens)) score += 40;

            if (score > 0 && year) {
                if (cardYear === year) score += 30;
                else if (cardYear) score -= 20;
            }

            if (score > 0 && (!best || score > best.score)) {
                best = { href, score };
            }
        }

        if (best) {
            console.log('[Guardaflix] Best match (score', best.score, '):', best.href);
            return best.href;
        }

        console.log('[Guardaflix] No confident match found in search page');
    } catch (e) {
        console.error(`[Guardaflix] Search failed: ${e}`);
    }
    return null;
}

import * as fs from 'fs';

async function resolvePageStream(pageUrl: string): Promise<Stream[]> {
    const streams: Stream[] = [];
    try {
        const res = await fetchWithBypass(pageUrl);
        const $ = cheerio.load(res.data);

        // Build options-to-language mapping from .aa-tbs li a span.server
        // e.g., href="#options-0" -> span.server contains "Loadm -ITA" or "-SUB"
        const optLangMap: Record<string, 'ITA' | 'SUB'> = {};
        $('.aa-tbs li a, .video-options ul li a').each((_, el) => {
            const href = $(el).attr('href');
            const serverSpan = $(el).find('span.server').text().toLowerCase();
            if (href && href.startsWith('#options-')) {
                const optId = href.substring(1); // Remove #
                if (serverSpan.includes('sub')) {
                    optLangMap[optId] = 'SUB';
                } else if (serverSpan.includes('ita')) {
                    optLangMap[optId] = 'ITA';
                }
            }
        });
        console.log('[Guardaflix] Options language mapping:', optLangMap);

        // Also check the main language group buttons (span.btn.active.rtg or span.btn.rtg)
        let defaultLang: 'ITA' | 'SUB' = 'ITA';
        const langGroupBtns = $('.video-options .d-flex-ch .btr span.btn');
        langGroupBtns.each((_, el) => {
            const text = $(el).text().toLowerCase();
            if ($(el).hasClass('active')) {
                if (text.includes('sub')) {
                    defaultLang = 'SUB';
                } else if (text.includes('ita')) {
                    defaultLang = 'ITA';
                }
            }
        });

        // Iterate over option divs and their iframes
        const optionDivs = $('.video.aa-tb[id^="options-"]');
        const extractionPromises: Promise<Stream[]>[] = [];

        for (const optDiv of optionDivs) {
            const optId = $(optDiv).attr('id') || '';
            const lang = optLangMap[optId] || defaultLang;
            const isSub = lang === 'SUB';

            const iframes = $(optDiv).find('iframe');
            for (const iframe of iframes) {
                let src = $(iframe).attr('data-src') || $(iframe).attr('src');
                if (!src) continue;
                if (src.startsWith('//')) src = 'https:' + src;

                const currentSrc = src;
                extractionPromises.push((async () => {
                    const localStreams: Stream[] = [];
                    // Direct Abyss (mload.cam/mloadm.cam) or legacy LoadM
                    if (isAbyssPlayerUrl(currentSrc)) {
                        const stream = await extractAbyssStream(currentSrc, pageUrl, isSub);
                        if (stream) localStreams.push(stream);
                    } else if (currentSrc.includes('loadm')) {
                        const stream = await extractLoadM(currentSrc, pageUrl, isSub);
                        if (stream) localStreams.push(stream);
                    }
                    // Recursive Embed (trembed)
                    else if (currentSrc.includes('trembed=')) {
                        console.log(`[Guardaflix] Inspecting embed: ${currentSrc}`);
                        try {
                            const embedRes = await fetchWithBypass(currentSrc, { headers: { 'Referer': pageUrl } });
                            const $embed = cheerio.load(embedRes.data);
                            const nestedIframes = $embed('iframe');
                            const nestedPromises: Promise<Stream | null>[] = [];
                            for (const nested of nestedIframes) {
                                let nSrc = $(nested).attr('data-src') || $(nested).attr('src');
                                if (nSrc) {
                                    if (nSrc.startsWith('//')) nSrc = 'https:' + nSrc;
                                    if (isAbyssPlayerUrl(nSrc)) {
                                        nestedPromises.push(extractAbyssStream(nSrc, pageUrl, isSub));
                                    } else if (nSrc.includes('loadm')) {
                                        nestedPromises.push(extractLoadM(nSrc, pageUrl, isSub));
                                    }
                                }
                            }
                            const nestedResults = await Promise.all(nestedPromises);
                            for (const ns of nestedResults) if (ns) localStreams.push(ns);
                        } catch (e) {
                            console.error(`[Guardaflix] Failed to inspect embed: ${e}`);
                        }
                    }
                    return localStreams;
                })());
            }
        }

        const results = await Promise.all(extractionPromises);
        for (const group of results) {
            for (const s of group) streams.push(s);
        }

        // Fallback: if no options found, try all iframes directly (legacy behavior)
        if (streams.length === 0) {
            const iframes = $('iframe');
            console.log(`[Guardaflix] Fallback: Found ${iframes.length} iframes on page`);
            const fallbackPromises: Promise<Stream[]>[] = [];

            for (const iframe of iframes) {
                let src = $(iframe).attr('data-src') || $(iframe).attr('src');
                if (!src) continue;
                if (src.startsWith('//')) src = 'https:' + src;

                const currentSrc = src;
                fallbackPromises.push((async () => {
                    const localStreams: Stream[] = [];
                    if (isAbyssPlayerUrl(currentSrc)) {
                        const stream = await extractAbyssStream(currentSrc, pageUrl, false);
                        if (stream) localStreams.push(stream);
                    } else if (currentSrc.includes('loadm')) {
                        const stream = await extractLoadM(currentSrc, pageUrl, false);
                        if (stream) localStreams.push(stream);
                    }
                    else if (currentSrc.includes('trembed=')) {
                        try {
                            const embedRes = await fetchWithBypass(currentSrc, { headers: { 'Referer': pageUrl } });
                            const $embed = cheerio.load(embedRes.data);
                            const nestedIframes = $embed('iframe');
                            const nestedPromises: Promise<Stream | null>[] = [];
                            for (const nested of nestedIframes) {
                                let nSrc = $(nested).attr('data-src') || $(nested).attr('src');
                                if (nSrc) {
                                    if (nSrc.startsWith('//')) nSrc = 'https:' + nSrc;
                                    if (isAbyssPlayerUrl(nSrc)) {
                                        nestedPromises.push(extractAbyssStream(nSrc, pageUrl, false));
                                    } else if (nSrc.includes('loadm')) {
                                        nestedPromises.push(extractLoadM(nSrc, pageUrl, false));
                                    }
                                }
                            }
                            const nestedResults = await Promise.all(nestedPromises);
                            for (const ns of nestedResults) if (ns) localStreams.push(ns);
                        } catch { }
                    }
                    return localStreams;
                })());
            }
            const fallbackResults = await Promise.all(fallbackPromises);
            for (const group of fallbackResults) {
                for (const s of group) streams.push(s);
            }
        }
    } catch (e) {
        console.error(`[Guardaflix] Resolve page failed: ${e}`);
    }
    return streams;
}

// --- HELPER: TMDB ---
// Keep using native fetch here too for consistency, or generic axios.
// TMDB API doesn't need proxy usually, but let's stick to simple fetch.
interface CacheEntry<T> {
    value: T;
    expiresAt: number;
}

const TMDB_TITLE_CACHE = new Map<string, CacheEntry<{ name: string, year: string } | null>>();
const TMDB_TITLE_CACHE_TTL = 7 * 24 * 60 * 60 * 1000; // 7 days
const TMDB_TITLE_CACHE_MAX_SIZE = 10000;

async function getTmdbTitle(type: string, paramId: string, tmdbApiKey?: string): Promise<{ name: string, year: string } | null> {
    const cacheKey = `${type}:${paramId}`;
    const cached = TMDB_TITLE_CACHE.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
        return cached.value;
    }

    try {
        const apiKey = tmdbApiKey || '40a9faa1f6741afb2c0c40238d85f8d0';
        const imdbId = paramId.split(':')[0];

        let url: string;
        if (paramId.startsWith('tmdb:')) {
            const tmdbId = paramId.replace('tmdb:', '');
            url = `https://api.themoviedb.org/3/${type === 'series' ? 'tv' : 'movie'}/${tmdbId}?api_key=${apiKey}&language=it-IT`;
        } else {
            url = `https://api.themoviedb.org/3/find/${imdbId}?api_key=${apiKey}&external_source=imdb_id&language=it-IT`;
        }

        console.log(`[Guardaflix] Fetching TMDB info from: ${url}`);
        const res = await fetchWithTimeout(url, {}, 5000);
        const data: any = await res.json();

        let result: { name: string, year: string } | null = null;
        if (paramId.startsWith('tmdb:')) {
            const name = data.title || data.name || data.original_title || data.original_name;
            const date = data.release_date || data.first_air_date || '';
            const year = date.split('-')[0];
            result = { name, year };
        } else {
            const results = type === 'series' ? data.tv_results : data.movie_results;
            if (results && results.length > 0) {
                const first = results[0];
                const name = first.title || first.name || first.original_title || first.original_name;
                const date = first.release_date || first.first_air_date || '';
                const year = date.split('-')[0];
                result = { name, year };
            }
        }

        if (TMDB_TITLE_CACHE.size >= TMDB_TITLE_CACHE_MAX_SIZE) {
            const firstKey = TMDB_TITLE_CACHE.keys().next().value;
            if (firstKey !== undefined) TMDB_TITLE_CACHE.delete(firstKey);
        }
        TMDB_TITLE_CACHE.set(cacheKey, { value: result, expiresAt: Date.now() + TMDB_TITLE_CACHE_TTL });
        return result;

    } catch (e) {
        console.error(`[Guardaflix] TMDB fetch failed: ${e}`);
        return null;
    }
}

async function getCinemetaMeta(type: string, paramId: string): Promise<{ name: string, year: string } | null> {
    const imdbId = paramId.split(':')[0]; // tt12345
    try {
        const url = `https://v3-cinemeta.strem.io/meta/${type}/${imdbId}.json`;
        console.log(`[Guardaflix] Fetching Cinemeta from: ${url}`);
        const res = await fetchWithTimeout(url, {}, 5000);
        const data: any = await res.json();
        if (data && data.meta) {
            return {
                name: data.meta.name,
                year: data.meta.year || (data.meta.releaseInfo || '').split('-')[0]
            };
        }
    } catch (e) {
        console.error(`[Guardaflix] Cinemeta fetch failed: ${e}`);
    }
    return null;
}

// --- PUBLIC INTERFACE ---

export async function getGuardaflixStreams(type: string, id: string, tmdbApiKey?: string): Promise<Stream[]> {
    return await getGuardaflixStreamsCore(type, id, tmdbApiKey);
}

async function getGuardaflixStreamsCore(type: string, id: string, tmdbApiKey?: string): Promise<Stream[]> {
    // Only Movies supported for now
    if (type !== 'movie') return [];

    console.log(`[Guardaflix] Requesting: ${id} (${type})`);

    let imdbId = id;
    if (id.includes(':')) {
        imdbId = id.split(':')[0];
    }

    // Fetch Metadata (TMDB)
    const tmdbMeta = await getTmdbTitle(type, imdbId, tmdbApiKey);
    if (!tmdbMeta) {
        console.log(`[Guardaflix] Meta not found for ${imdbId}, skipping.`);
        return [];
    }

    const { name, year } = tmdbMeta;
    console.log(`[Guardaflix] TMDB (IT) found: ${name} (${year})`);

    const pageUrl = await searchGuardaflix(name, year);
    if (!pageUrl) {
        console.log(`[Guardaflix] Not found on site (IT): ${name}`);

        // Fallback: Try English title if we used TMDB (IT)
        // Check cinemeta for english title
        if (tmdbMeta) {
            const engMeta = await getCinemetaMeta(type, imdbId);
            if (engMeta && engMeta.name !== name) {
                console.log(`[Guardaflix] Trying fallback with English title: ${engMeta.name}`);
                const engUrl = await searchGuardaflix(engMeta.name, year);
                if (engUrl) {
                    console.log(`✅ [Guardaflix] Found with English title!`);
                    return await resolvePageStream(engUrl);
                }
            }
        }
        return [];
    }

    return await resolvePageStream(pageUrl);
}

// End of file
