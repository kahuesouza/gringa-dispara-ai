// Gringa Dispara Aí — servidor de conexão do WhatsApp (QR Code) e fila de disparo
// Rode com: npm start   ·   configuração no arquivo .env (criado sozinho na primeira vez)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pino from 'pino';
import QRCode from 'qrcode';
import makeWASocket, { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, Browsers } from '@whiskeysockets/baileys';

const DIR = path.dirname(fileURLToPath(import.meta.url));
// na nuvem, DATA_DIR aponta para o volume que guarda a sessão do WhatsApp entre reinícios
const DATA = process.env.DATA_DIR || path.join(DIR, 'data');
const AUTH = path.join(DATA, 'auth');
fs.mkdirSync(AUTH, { recursive: true });

/* ---------- Configuração ---------- */
const ENV_FILE = path.join(DIR, '.env');
if (!process.env.API_KEY && !fs.existsSync(ENV_FILE)) {
  fs.writeFileSync(ENV_FILE, `PORT=3333\nAPI_KEY=${crypto.randomBytes(12).toString('hex')}\nTZ_NAME=America/Sao_Paulo\n`);
}
const env = !fs.existsSync(ENV_FILE) ? {} : Object.fromEntries(fs.readFileSync(ENV_FILE, 'utf8').split(/\r?\n/).filter(l => l.includes('=')).map(l => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()]));
const PORT = +(process.env.PORT || env.PORT || 3333);
const API_KEY = process.env.API_KEY || env.API_KEY;
const TZ_NAME = process.env.TZ_NAME || env.TZ_NAME || 'America/Sao_Paulo';
const log = pino({ level: 'warn' });

/* ---------- Estado salvo em disco ---------- */
const STATE_FILE = path.join(DATA, 'campaign.json');
let C = load(STATE_FILE, { id: null, status: 'idle', items: [], settings: {}, nextAt: 0, sinceBreak: 0, day: { date: '', count: 0 }, note: '' });
function load(f, d) { try { return Object.assign(d, JSON.parse(fs.readFileSync(f, 'utf8'))); } catch { return d; } }
let saveT = null;
function save() { clearTimeout(saveT); saveT = setTimeout(() => fs.writeFile(STATE_FILE, JSON.stringify(C), () => {}), 200); }

/* ---------- WhatsApp por QR Code ---------- */
let sock = null, waStarted = false, conn = { state: 'off', qr: null, me: null, error: '' };
function ensureWA() { if (!waStarted) { waStarted = true; conn.state = 'starting'; startWA(); } }
async function startWA() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH);
  let version;
  try { ({ version } = await fetchLatestBaileysVersion()); } catch { /* usa a padrão */ }
  sock = makeWASocket({ auth: state, version, logger: log, browser: Browsers.windows('Chrome'), markOnlineOnConnect: false, syncFullHistory: false });
  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('connection.update', async u => {
    if (u.qr) { conn.state = 'qr'; conn.qr = await QRCode.toDataURL(u.qr, { margin: 1, width: 320 }); }
    if (u.connection === 'connecting' && conn.state !== 'qr') conn.state = 'connecting';
    if (u.connection === 'open') {
      conn = { state: 'open', qr: null, me: { id: sock.user?.id?.split(':')[0].split('@')[0], name: sock.user?.name || '' }, error: '' };
      console.log('✔ WhatsApp conectado:', conn.me.id);
    }
    if (u.connection === 'close') {
      const code = u.lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        console.log('✖ Sessão encerrada no celular. Gerando QR novo…');
        fs.rmSync(AUTH, { recursive: true, force: true }); fs.mkdirSync(AUTH, { recursive: true });
        conn = { state: 'starting', qr: null, me: null, error: 'Sessão desconectada. Leia o QR de novo.' };
        if (C.status === 'running') { C.status = 'paused'; C.note = 'Pausado: WhatsApp desconectado.'; save(); }
      } else {
        conn.state = 'connecting';
      }
      setTimeout(startWA, 2500);
    }
  });
}

/* ---------- Regras de envio ---------- */
function nowParts() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: TZ_NAME, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date()).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, min: (+p.hour % 24) * 60 + +p.minute };
}
function hm(s) { const [h, m] = String(s || '0:0').split(':').map(Number); return (h || 0) * 60 + (m || 0); }
function inHours(s) {
  if (!s.hFrom || !s.hTo) return true;
  const n = nowParts().min, a = hm(s.hFrom), b = hm(s.hTo);
  return a <= b ? (n >= a && n < b) : (n >= a || n < b);
}
function today() { const d = nowParts().date; if (C.day.date !== d) C.day = { date: d, count: 0 }; return C.day; }
const sleep = ms => new Promise(r => setTimeout(r, ms));

let busy = false;
async function loop() {
  if (busy) return; busy = true;
  try {
    if (C.status !== 'running') return;
    const s = C.settings;
    const item = C.items.find(i => i.status === 'pending');
    if (!item) { C.status = 'done'; C.note = 'Disparo concluído.'; save(); return; }
    if (conn.state !== 'open') { C.note = 'Aguardando o WhatsApp conectar…'; return; }
    if (s.dayCap > 0 && today().count >= s.dayCap) { C.note = `Limite do dia (${s.dayCap}) atingido. Continua amanhã sozinho.`; return; }
    if (!inHours(s)) { C.note = `Fora do horário (${s.hFrom} às ${s.hTo}). Retoma sozinho no horário.`; return; }
    if (Date.now() < C.nextAt) { C.note = C.breakNote || ''; return; }

    C.note = 'Enviando…';
    item.status = 'sending'; save();
    try {
      const [res] = await sock.onWhatsApp(item.phone + '@s.whatsapp.net');
      if (!res?.exists) { item.status = 'no_wa'; item.at = Date.now(); save(); return; }
      await sock.sendPresenceUpdate('composing', res.jid);
      await sleep(Math.min(6000, 1200 + item.text.length * 25));
      await sock.sendPresenceUpdate('paused', res.jid);
      await sock.sendMessage(res.jid, { text: item.text });
      item.status = 'sent'; item.at = Date.now();
      today().count++;
      C.sinceBreak++;
      let wait = s.minS + Math.random() * Math.max(0, s.maxS - s.minS);
      C.breakNote = 'Intervalo entre mensagens';
      if (s.batchN > 0 && s.batchMin > 0 && C.sinceBreak >= s.batchN) { wait = s.batchMin * 60; C.sinceBreak = 0; C.breakNote = 'Pausa do lote'; }
      C.nextAt = Date.now() + Math.round(wait * 1000);
    } catch (e) {
      item.status = 'error'; item.error = String(e?.message || e).slice(0, 140); item.at = Date.now();
      C.nextAt = Date.now() + 15000;
    }
    save();
  } finally { busy = false; }
}
setInterval(loop, 1000);

// Plano gratuito do Render dorme após 15 min sem acesso. Enquanto o WhatsApp está
// conectado ou há disparo em andamento, o servidor acessa a si mesmo a cada 10 min.
const SELF_URL = process.env.RENDER_EXTERNAL_URL || process.env.SELF_URL || '';
if (SELF_URL) {
  setInterval(() => {
    const busyNow = conn.state === 'open' || conn.state === 'qr' || ['running', 'paused'].includes(C.status);
    if (busyNow) fetch(SELF_URL.replace(/\/+$/, '') + '/').catch(() => {});
  }, 10 * 60 * 1000);
}

/* ---------- API ---------- */
function summary() {
  const n = st => C.items.filter(i => i.status === st).length;
  return { id: C.id, status: C.status, note: C.note, nextAt: C.nextAt, total: C.items.length,
    sent: n('sent'), pending: n('pending') + n('sending'), noWa: n('no_wa'), errors: n('error'), today: today().count, settings: C.settings };
}
function send(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}
function cors(req, res) {
  res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*');
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Api-Key');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
}
function body(req) {
  return new Promise((ok, bad) => {
    let d = ''; req.on('data', c => { d += c; if (d.length > 5e6) req.destroy(); });
    req.on('end', () => { try { ok(d ? JSON.parse(d) : {}); } catch (e) { bad(e); } });
  });
}
const num = (v, a, b, d) => Math.max(a, Math.min(b, Number.isFinite(+v) ? +v : d));

http.createServer(async (req, res) => {
  cors(req, res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/' ) return send(res, 200, { app: 'gringa-dispara-ai', ok: true });
  const key = req.headers['x-api-key'] || '';
  if (!API_KEY || key.length !== API_KEY.length || !crypto.timingSafeEqual(Buffer.from(key), Buffer.from(API_KEY))) return send(res, 401, { error: 'Chave de acesso incorreta.' });
  try {
    if (req.method === 'GET' && url.pathname === '/status') {
      if (url.searchParams.get('mode') === 'qr') ensureWA();
      return send(res, 200, { conn, campaign: summary() });
    }
    if (req.method === 'GET' && url.pathname === '/campaign') return send(res, 200, { ...summary(), items: C.items.map(({ phone, status, at, error }) => ({ phone, status, at, error })) });
    if (req.method === 'POST' && url.pathname === '/campaign') {
      const b = await body(req);
      if (C.status === 'running') return send(res, 409, { error: 'Já existe um disparo rodando. Pare ele antes.' });
      const seen = new Set();
      const s = b.settings || {};
      if (conn.state !== 'open') return send(res, 400, { error: 'Conecte o WhatsApp pelo QR Code antes de disparar.' });
      const items = (b.items || []).map(i => ({ phone: String(i.phone || '').replace(/\D/g, ''), text: String(i.text || '').slice(0, 4000), status: 'pending' }))
        .filter(i => i.phone.length >= 10 && i.text.trim() && !seen.has(i.phone) && seen.add(i.phone));
      if (!items.length) return send(res, 400, { error: 'Nenhum contato válido para enviar.' });
      const minS = num(s.minS, 1, 3600, 25), maxS = Math.max(minS, num(s.maxS, 1, 3600, 60));
      C = { ...C, id: Date.now().toString(36), status: 'running', items, nextAt: 0, sinceBreak: 0, note: 'Começando…',
        settings: { minS, maxS, batchN: num(s.batchN, 0, 500, 15), batchMin: num(s.batchMin, 0, 240, 8), dayCap: num(s.dayCap, 0, 5000, 80), hFrom: s.hFrom || '', hTo: s.hTo || '' } };
      save(); return send(res, 200, summary());
    }
    if (req.method === 'POST' && url.pathname === '/campaign/pause') { if (C.status === 'running') { C.status = 'paused'; C.note = 'Pausado por você.'; save(); } return send(res, 200, summary()); }
    if (req.method === 'POST' && url.pathname === '/campaign/resume') { if (C.status === 'paused') { C.status = 'running'; C.note = ''; save(); } return send(res, 200, summary()); }
    if (req.method === 'POST' && url.pathname === '/campaign/stop') {
      C.items.forEach(i => { if (i.status === 'pending' || i.status === 'sending') i.status = 'cancelled'; });
      C.status = 'stopped'; C.note = 'Disparo parado.'; save(); return send(res, 200, summary());
    }
    if (req.method === 'POST' && url.pathname === '/logout') {
      if (C.status === 'running') { C.status = 'paused'; C.note = 'Pausado: WhatsApp desconectado.'; save(); }
      try { await sock?.logout(); } catch { /* já desconectado */ }
      return send(res, 200, { ok: true });
    }
    send(res, 404, { error: 'Rota não encontrada.' });
  } catch (e) { send(res, 400, { error: 'Pedido inválido.' }); }
}).listen(PORT, () => {
  console.log(`\nGringa Dispara Aí — servidor ligado na porta ${PORT}`);
  if (!process.env.API_KEY) console.log(`Chave de acesso (cole na plataforma): ${API_KEY}\n`);
});

if (C.status === 'running' || C.status === 'sending') { C.items.forEach(i => { if (i.status === 'sending') i.status = 'pending'; }); }
// liga a conexão por QR sozinho se já havia um número conectado
if (fs.existsSync(path.join(AUTH, 'creds.json'))) ensureWA();
