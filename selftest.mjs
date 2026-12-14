// Long-run check of the Gemini live connection, run on the server (which holds the key).
// It plays a looping speech clip into Gemini for N minutes, the way the page does, and records what happens.
// Two runs side by side: 'old' renews only when Gemini says goAway or closes (the page before Dec 14),
// 'new' also renews before 9 minutes and when speech gets no captions for 25 s (the page now).
import { createHash } from 'node:crypto';
import { WebSocket } from 'ws';

const TOKEN_SHA = '040ced5457676f4c2b2aea32aac98c69b14146a4996af523111ef8bb45d0165a';
const CLIP = 'https://raw.githubusercontent.com/ggerganov/whisper.cpp/master/samples/jfk.wav';
const MODEL = 'models/gemini-3.5-live-translate-preview';
const runs = {};

export const tokenOk = t => createHash('sha256').update(String(t || '')).digest('hex') === TOKEN_SHA;
export const results = () => Object.fromEntries(Object.entries(runs).map(([k, r]) => [k, r.report()]));

async function loadClip() {
  const buf = Buffer.from(await (await fetch(CLIP)).arrayBuffer());
  let i = 12, data = null;
  while (i < buf.length - 8) { const id = buf.toString('ascii', i, i + 4), n = buf.readUInt32LE(i + 4); if (id === 'data') { data = buf.subarray(i + 8, i + 8 + n); break; } i += 8 + n + (n & 1); }
  return Buffer.concat([data, Buffer.alloc(16000 * 2 * 3)]); // 16 kHz mono 16-bit, then 3 s of silence
}

export async function start({ url, key, minutes = 50, modes = ['old', 'new'] }) {
  const clip = await loadClip();
  for (const mode of modes) { runs[mode]?.stop('replaced'); runs[mode] = run({ url, key, minutes, mode, clip }); }
}

function run({ url, key, minutes, mode, clip }) {
  const t0 = Date.now(), log = [], perMinute = [];
  const el = () => { const s = Math.round((Date.now() - t0) / 1000); return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
  const note = m => { log.push(`${el()} ${m}`); if (log.length > 300) log.shift(); };
  let ws = null, connected = false, reconnecting = false, ended = false, conns = 0, captions = 0, lastCaption = Date.now(), openedAt = 0, speechMs = 0, stallLimit = 25000, pos = 0, sent = 0, pongs = 0, stalls = 0;

  const open = () => new Promise((resolve, reject) => {
    const sock = new WebSocket(url + '?key=' + encodeURIComponent(key)), n = conns + 1, born = Date.now();
    let ready = false;
    const to = setTimeout(() => { if (!ready) { sock.terminate(); reject(new Error('timeout')); } }, 15000);
    sock.on('open', () => sock.send(JSON.stringify({ setup: { model: MODEL, generationConfig: { responseModalities: ['AUDIO'], translationConfig: { targetLanguageCode: 'ko', echoTargetLanguage: true } }, inputAudioTranscription: {}, outputAudioTranscription: {} } })));
    sock.on('pong', () => pongs++);
    sock.on('message', d => {
      let m; try { m = JSON.parse(d.toString()); } catch { return; }
      if (m.setupComplete && !ready) {
        ready = true; clearTimeout(to); conns = n;
        const old = ws; ws = sock; connected = true; openedAt = Date.now(); lastCaption = Date.now(); speechMs = 0;
        note(`connection #${n} open`); try { old?.close(); } catch {}
        resolve();
      }
      const c = m.serverContent;
      if (c?.inputTranscription?.text || c?.outputTranscription?.text) {
        if (sock === ws) { captions++; lastCaption = Date.now(); speechMs = 0; stallLimit = 25000; const mi = Math.floor((Date.now() - t0) / 60000); perMinute[mi] = (perMinute[mi] || 0) + 1; }
      }
      if (m.goAway && sock === ws) { note(`#${n} goAway timeLeft=${m.goAway.timeLeft} after ${Math.round((Date.now() - born) / 1000)}s`); renew(); }
    });
    sock.on('close', (code, reason) => {
      clearTimeout(to);
      if (!ready) { reject(new Error(`closed ${code} ${String(reason).slice(0, 200)}`)); return; }
      note(`#${n} closed ${code} after ${Math.round((Date.now() - born) / 1000)}s ${String(reason).slice(0, 200)}`);
      if (sock === ws) { connected = false; ws = null; if (!ended) renew(); }
    });
    sock.on('error', e => note(`#${n} error ${e.message}`));
  });

  async function renew() {
    if (reconnecting || ended) return; reconnecting = true;
    for (let k = 1; !ended; k++) {
      if (k > 1) await new Promise(r => setTimeout(r, Math.min(10000, 500 * 2 ** (k - 1))));
      try { await open(); reconnecting = false; return; } catch (e) { note(`reconnect try ${k} failed: ${e.message}`); }
    }
    reconnecting = false;
  }

  const tick = setInterval(() => {
    // send audio in real time, 100 ms per message
    const due = Math.floor((Date.now() - t0) / 100);
    while (sent < due) {
      const chunk = Buffer.alloc(3200); for (let j = 0; j < 3200; j++) { chunk[j] = clip[pos]; pos = (pos + 1) % clip.length; }
      let sq = 0; for (let j = 0; j < 3200; j += 2) { const v = chunk.readInt16LE(j) / 32768; sq += v * v; }
      if (Math.sqrt(sq / 1600) > 0.02) speechMs += 100;
      if (connected && ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ realtimeInput: { audio: { data: chunk.toString('base64'), mimeType: 'audio/pcm;rate=16000' } } }));
      sent++;
    }
    const now = Date.now();
    if (!connected || reconnecting) return;
    if (speechMs >= stallLimit && now - lastCaption >= stallLimit) {
      stalls++; note(`stall: ${Math.round((now - lastCaption) / 1000)}s of speech without captions` + (mode === 'new' ? ' -> renew' : ' (old page would do nothing)'));
      speechMs = 0; stallLimit = Math.min(120000, stallLimit * 2);
      if (mode === 'new') { const old = ws; ws = null; connected = false; try { old?.close(); } catch {} renew(); }
    } else if (mode === 'new' && now - openedAt > 9 * 60000 && now - lastCaption > 1500) { note('9 minutes: renew early'); openedAt = now; renew(); }
  }, 100);
  const ping = setInterval(() => { if (ws?.readyState === WebSocket.OPEN) try { ws.ping(); } catch {} }, 20000);
  const timer = setTimeout(() => stop('finished'), minutes * 60000);
  function stop(why) { if (ended) return; ended = true; clearInterval(tick); clearInterval(ping); clearTimeout(timer); note(`stopped: ${why}`); try { ws?.close(); } catch {} }
  note(`start mode=${mode} minutes=${minutes}`);
  renew();
  return {
    stop,
    report: () => ({ mode, running: !ended, elapsed: el(), connections: conns, captions, stalls, pings_answered: pongs, seconds_since_last_caption: Math.round((Date.now() - lastCaption) / 1000), captions_per_minute: Array.from(perMinute, v => v || 0).join(' '), log }),
  };
}
