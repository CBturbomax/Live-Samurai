import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { WebSocketServer, WebSocket } from 'ws';
import * as selftest from './selftest.mjs';

const html = await readFile(new URL('./index.html', import.meta.url));
const port = Number(process.env.PORT || 3000);
// The key lives only in the server environment (Railway variable), never in the public source.
const GEMINI_KEY = (process.env.GEMINI_API_KEY || '').trim();
const GEMINI_URL = process.env.GEMINI_WS_URL || 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

const GEMINI_REST = (process.env.GEMINI_REST_URL || 'https://generativelanguage.googleapis.com').replace(/\/$/, '');

// Second-pass translation: a text model re-translates each finished segment with context.
// Candidate models per api key, best first. A model that hits its quota is skipped until it recovers,
// so the second pass keeps working on whichever model still has quota (the free tier allows few requests per day).
const refineModels = new Map(); // api key -> Promise<string[]>
const exhaustedUntil = new Map(); // model name -> timestamp
function refineCandidates(key) {
  if (process.env.GEMINI_REFINE_MODEL) return Promise.resolve(process.env.GEMINI_REFINE_MODEL.split(',').map(m => m.trim().replace(/^(?!models\/)/, 'models/')));
  if (!refineModels.has(key)) {
    refineModels.set(key, (async () => {
      const r = await fetch(GEMINI_REST + '/v1beta/models?pageSize=1000', { headers: { 'x-goog-api-key': key }, signal: AbortSignal.timeout(15000) });
      if (!r.ok) throw new Error('model list HTTP ' + r.status);
      const names = ((await r.json()).models || []).filter(m => (m.supportedGenerationMethods || []).includes('generateContent')).map(m => m.name);
      const version = n => parseFloat(n.match(/gemini-([\d.]+)/)[1]);
      const tier = n => /-flash$/.test(n) ? 0 : /-flash-lite$/.test(n) ? 1 : 2; // 2 = preview builds
      // Newest generation first; within a generation Flash, then Flash-Lite, then their previews.
      return names.filter(n => /^models\/gemini-[\d.]+-flash(-lite)?(-preview)?$/.test(n)).sort((a, b) => version(b) - version(a) || tier(a) - tier(b)).slice(0, 8);
    })().catch(err => { console.error('Refine model lookup failed:', err.message); setTimeout(() => refineModels.delete(key), 60000); return []; }));
  }
  return refineModels.get(key);
}
const available = models => models.filter(m => (exhaustedUntil.get(m) || 0) < Date.now());
if (GEMINI_KEY) refineCandidates(GEMINI_KEY).then(m => console.log('Refine models:', m.join(', ')));

const REFINE_SYSTEM = `You are a professional interpreter working at investor and company meetings. You receive one segment of a live speech-recognition transcript and must return its Korean translation.
- Translate accurately and naturally, in the polite spoken register used in business meetings (합니다체/해요체).
- The transcript may contain recognition errors. Use the earlier segments and the glossary to fix obvious errors, but do not invent content.
- Keep every number, unit, date, company name, product name and ticker exact. Follow the glossary when it gives a Korean term.
- Do not summarize, add, omit or explain. If the segment ends mid-sentence, translate only what is there.
- Return JSON with two fields: "transcript" (the current segment in its original language with recognition errors corrected, filler words like "uh" removed) and "translation" (its Korean translation).`;
const REFINE_AUDIO_NOTE = `[Audio]
A recording of roughly this part of the meeting is attached. It may begin a few seconds before the current segment and include the end of the previous one. Listen to it to correct words, names, abbreviations and numbers that the speech recognizer got wrong in the current segment. The transcript defines where the segment begins and ends: do not transcribe or translate speech outside it.`;
const REFINE_SCHEMA = { type: 'OBJECT', properties: { transcript: { type: 'STRING' }, translation: { type: 'STRING' } }, required: ['transcript', 'translation'] };

// 16 kHz mono 16-bit PCM -> WAV
function wavFromPcm(pcm) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(16000, 24); h.writeUInt32LE(32000, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

function readJson(req, limit = 3 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const parts = [];
    req.on('data', d => { size += d.length; if (size > limit) { reject(new Error('too large')); req.destroy(); } else parts.push(d); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(parts).toString() || '{}')); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
const clip = (v, n) => String(v || '').slice(0, n);
async function handleRefine(req, res) {
  const send = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };
  try {
    let sameSite = false; try { sameSite = new URL(req.headers.origin).host === req.headers.host; } catch {}
    if (!sameSite) return send(403, { error: 'forbidden' });
    const key = GEMINI_KEY || clip(req.headers['x-gemini-key'], 200).trim();
    if (!key) return send(503, { error: 'no key' });
    const body = await readJson(req);
    const text = clip(body.text, 4000).trim();
    if (!text) return send(400, { error: 'empty' });
    const candidates = await refineCandidates(key);
    if (!candidates.length) return send(503, { error: 'no model' });
    const context = (Array.isArray(body.context) ? body.context : []).slice(-3)
      .map(c => `원문: ${clip(c.original, 1500)}\n번역: ${clip(c.translation, 1500)}`).join('\n\n');
    let wav = '';
    if (typeof body.audio === 'string' && body.audio.length > 4000 && body.audio.length < 2_600_000) {
      const pcm = Buffer.from(body.audio, 'base64');
      wav = wavFromPcm(pcm.subarray(0, pcm.length & ~1)).toString('base64');
    }
    const promptFor = withAudio => [
      body.glossary ? `[Glossary]\n${clip(body.glossary, 2000)}` : '',
      context ? `[Earlier segments, for context only]\n${context}` : '',
      body.live ? `[Rough live translation of the current segment, may be incomplete]\n${clip(body.live, 4000)}` : '',
      withAudio ? REFINE_AUDIO_NOTE : '',
      `[Current segment${body.languageCode ? ' (' + clip(body.languageCode, 20) + ')' : ''}, as recognized]\n${text}`,
    ].filter(Boolean).join('\n\n');
    const call = (model, withAudio) => fetch(`${GEMINI_REST}/v1beta/${model}:generateContent`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key }, signal: AbortSignal.timeout(25000),
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: REFINE_SYSTEM }] },
        contents: [{ role: 'user', parts: [{ text: promptFor(withAudio) }, ...(withAudio ? [{ inlineData: { mimeType: 'audio/wav', data: wav } }] : [])] }],
        generationConfig: { temperature: 0.2, responseMimeType: 'application/json', responseSchema: REFINE_SCHEMA },
      }),
    });
    let usedAudio = Boolean(wav), model = '', r = null, detail = '';
    for (model of available(candidates)) {
      usedAudio = Boolean(wav); r = await call(model, usedAudio);
      if (!r.ok && usedAudio && r.status !== 429) { // the audio attempt failed: fall back to the text-only second pass
        console.error('Refine with audio failed:', model, r.status, clip(await r.text(), 300)); usedAudio = false; r = await call(model, false);
      }
      if (r.ok) break;
      detail = clip(await r.text(), 1500);
      console.error('Refine failed:', model, r.status, clip(detail, 400));
      if (r.status !== 429 && r.status !== 404 && r.status !== 503) break;
      // Quota reached (or model unavailable): rest this model and try the next one. Daily limits rest for an hour, per-minute ones for a minute.
      exhaustedUntil.set(model, Date.now() + (r.status === 429 && !/per day/i.test(detail) ? 60_000 : 3_600_000));
    }
    if (!r) return send(429, { error: 'all models are over quota' });
    if (!r.ok) return send(r.status === 429 ? 429 : 502, { error: 'gemini ' + r.status, model, detail });
    const data = await r.json();
    const raw = (data.candidates?.[0]?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('').trim();
    let out; try { out = JSON.parse(raw); } catch { out = { translation: raw }; }
    send(200, { translation: clip(out.translation, 6000).trim(), transcript: clip(out.transcript, 6000).trim(), model, usedAudio });
  } catch (err) { console.error('Refine error:', err.message); send(502, { error: String(err.message || err) }); }
}

const server = http.createServer(async (req, res) => {
  if (req.url === '/' || req.url?.startsWith('/?') || req.url === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(html);
  } else if (req.url === '/config') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ serverKey: Boolean(GEMINI_KEY), refineModels: GEMINI_KEY ? available(await refineCandidates(GEMINI_KEY)) : [] }));
  } else if (req.url === '/refine' && req.method === 'POST') {
    await handleRefine(req, res);
  } else if (req.url?.startsWith('/selftest/start')) {
    const q = new URL(req.url, 'http://x').searchParams;
    if (!GEMINI_KEY || !selftest.tokenOk(q.get('token'))) { res.writeHead(403); res.end('forbidden'); return; }
    try { await selftest.start({ url: GEMINI_URL, key: GEMINI_KEY, minutes: Math.min(90, Number(q.get('minutes')) || 50) }); res.writeHead(200); res.end('started'); }
    catch (e) { res.writeHead(500); res.end(String(e.message)); }
  } else if (req.url === '/selftest/result') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(selftest.results(), null, 1));
  } else if (req.url === '/stats') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ...stats, uptime: Math.round(process.uptime()), events }, null, 1));
  } else if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('ok');
  } else { res.writeHead(404); res.end('Not found'); }
});

// Close codes that may not be sent in a close frame are mapped to 1011.
const safeCode = code => (code >= 3000 && code <= 4999) || [1000, 1001, 1002, 1003, 1007, 1008, 1009, 1011].includes(code) ? code : 1011;
const safeReason = reason => Buffer.from(String(reason || '')).subarray(0, 120).toString();

const wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });

// Recent relay events, readable at /stats, so a stopped session can be explained afterwards.
const events = [];
const stats = { opened: 0, active: 0, upstreamPongs: 0, clientPongs: 0, upstreamDead: 0, clientDead: 0 };
function note(msg) { const line = new Date().toISOString().slice(11, 19) + ' ' + msg; events.push(line); if (events.length > 80) events.shift(); console.log(line); }

server.on('upgrade', (req, socket, head) => {
  const sameSite = () => { try { return new URL(req.headers.origin).host === req.headers.host; } catch { return false; } };
  if (req.url !== '/live' || !GEMINI_KEY || !sameSite()) {
    note(`refused upgrade: url=${String(req.url).slice(0, 40)} key=${Boolean(GEMINI_KEY)} origin=${String(req.headers.origin).slice(0, 60)} host=${String(req.headers.host).slice(0, 60)}`);
    socket.destroy(); return;
  }
  wss.handleUpgrade(req, socket, head, client => {
    const id = ++stats.opened, t0 = Date.now(); stats.active++;
    const age = () => Math.round((Date.now() - t0) / 1000) + 's';
    const upstream = new WebSocket(GEMINI_URL + '?key=' + encodeURIComponent(GEMINI_KEY));
    const queue = [];
    // Heartbeat both ways: a connection that died without a close frame (Wi-Fi drop, sleeping laptop, proxy cut)
    // is noticed within about a minute and closed, so the page reconnects and no Gemini session is left hanging.
    let clientSeen = Date.now(), upstreamSeen = Date.now();
    client.on('pong', () => { clientSeen = Date.now(); stats.clientPongs++; });
    upstream.on('pong', () => { upstreamSeen = Date.now(); stats.upstreamPongs++; });
    const beat = setInterval(() => {
      const now = Date.now();
      if (now - clientSeen > 65000) { stats.clientDead++; note(`#${id} page stopped answering after ${age()}`); client.terminate(); return; }
      if (upstream.readyState === WebSocket.OPEN && now - upstreamSeen > 65000) { stats.upstreamDead++; note(`#${id} Gemini stopped answering after ${age()}`); upstream.terminate(); return; }
      try { client.ping(); } catch {}
      if (upstream.readyState === WebSocket.OPEN) try { upstream.ping(); } catch {}
    }, 20000);
    client.on('message', (data, isBinary) => {
      clientSeen = Date.now();
      // The page's own keep-alive check: answer here, never forward it to Gemini.
      if (!isBinary && data.length < 40 && data.toString().startsWith('{"ping"')) {
        if (client.readyState === WebSocket.OPEN) client.send(data.toString().replace('ping', 'pong'));
        return;
      }
      if (upstream.readyState === WebSocket.OPEN) upstream.send(data, { binary: isBinary });
      else if (queue.length < 200) queue.push([data, isBinary]);
    });
    upstream.on('open', () => { for (const [data, isBinary] of queue.splice(0)) upstream.send(data, { binary: isBinary }); });
    upstream.on('message', (data, isBinary) => {
      upstreamSeen = Date.now();
      if (data.length < 300 && data.includes('goAway')) note(`#${id} Gemini goAway after ${age()}: ${data.toString().slice(0, 120)}`);
      if (client.readyState === WebSocket.OPEN) client.send(data, { binary: isBinary });
    });
    upstream.on('close', (code, reason) => {
      note(`#${id} Gemini closed ${code} after ${age()} ${safeReason(reason)}`);
      if (client.readyState <= WebSocket.OPEN) client.close(safeCode(code), safeReason(reason));
    });
    upstream.on('error', err => { note(`#${id} Gemini error after ${age()}: ${err.message}`); if (client.readyState <= WebSocket.OPEN) client.close(1011, 'Gemini upstream error'); });
    client.on('close', code => {
      clearInterval(beat); stats.active--;
      note(`#${id} page closed ${code} after ${age()}`);
      if (upstream.readyState <= WebSocket.OPEN) upstream.close();
    });
    client.on('error', () => upstream.terminate());
  });
});

server.listen(port, '0.0.0.0', () => console.log(`Live Samurai on ${port} · server key ${GEMINI_KEY ? 'set' : 'not set'}`));
