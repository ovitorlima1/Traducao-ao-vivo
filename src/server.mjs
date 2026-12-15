// Tradução ao vivo — serviço multi-evento.
//
// Unidade que escala: 1 evento = 1 palestrante + 1 sessão de tradução
// por idioma + N ouvintes. Vários eventos simultâneos = várias unidades
// isoladas neste mesmo processo (depois: vários contêineres atrás do
// mesmo plano de controle).
//
// Áudio: PCM16 mono 24 kHz via WebSocket (palestrante -> servidor ->
// API de tradução -> ouvintes). Sem SFU nesta fase: serve para poucos
// ouvintes por evento e valida o fluxo ponta a ponta. A troca futura
// por LiveKit/SFU não muda o modelo de eventos/idiomas/tokens.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";

const root = fileURLToPath(new URL("..", import.meta.url));
const publicDir = join(root, "public");
const PORT = Number(process.env.PORT || 3000);
const MOCK = process.env.MOCK_TRANSLATION === "1";
const API_KEY = process.env.OPENAI_API_KEY || "";
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || "";
const MAX_EVENTS = Number(process.env.MAX_EVENTS || 50);
const LANGUAGES = { en: "Inglês", pt: "Português", es: "Espanhol", fr: "Francês", de: "Alemão", it: "Italiano" };
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css" };

const events = new Map();
const id = () => randomBytes(6).toString("hex");
const token = () => randomBytes(16).toString("hex");

function json(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}
async function readJson(req) {
  let raw = "";
  for await (const c of req) raw += c;
  return raw ? JSON.parse(raw) : {};
}
function stats(ev) {
  return {
    id: ev.id, name: ev.name, languages: ev.languages, createdAt: ev.createdAt,
    speakerOnline: Boolean(ev.speaker), listeners: ev.listeners.size,
    sessions: [...ev.sessions.keys()],
    audioSeconds: Math.round(ev.audioBytes / 48000),
    estimatedCostUsd: Number(((ev.audioBytes / 48000 / 60) * 0.034 * ev.languages.length).toFixed(4)),
  };
}
function send(ws, obj) { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj)); }
function broadcastStatus(ev) {
  const msg = { type: "status", speakerOnline: Boolean(ev.speaker), listeners: ev.listeners.size };
  if (ev.speaker) send(ev.speaker, msg);
  for (const l of ev.listeners) send(l.ws, msg);
}
function toListeners(ev, lang, data, isBinary) {
  for (const l of ev.listeners) {
    if (l.lang !== lang || l.ws.readyState !== WebSocket.OPEN) continue;
    if (isBinary && l.ws.bufferedAmount > 1_000_000) continue; // ouvinte lento: pula áudio
    l.ws.send(data);
  }
}

// --- Sessão de tradução (1 por evento+idioma) ---
function openSession(ev, lang) {
  if (ev.sessions.has(lang)) return ev.sessions.get(lang);
  const session = { lang, ws: null, ready: MOCK, mockCaptionSent: false };
  ev.sessions.set(lang, session);
  if (MOCK) return session;
  if (!API_KEY) {
    session.error = "OPENAI_API_KEY não configurada (ou ligue MOCK_TRANSLATION=1).";
    return session;
  }
  const ws = new WebSocket("wss://api.openai.com/v1/realtime/translations?model=gpt-realtime-translate", {
    headers: { Authorization: `Bearer ${API_KEY}` },
  });
  session.ws = ws;
  ws.on("open", () => {
    session.ready = true;
    ws.send(JSON.stringify({
      type: "session.update",
      session: { audio: {
        input: { transcription: { model: "gpt-realtime-whisper" }, noise_reduction: { type: "near_field" } },
        output: { language: lang },
      } },
    }));
    console.log(`[evento ${ev.id}] sessão ${lang} aberta`);
  });
  ws.on("message", (data) => {
    let e; try { e = JSON.parse(data.toString()); } catch { return; }
    if (e.type === "session.output_audio.delta" && e.delta) {
      toListeners(ev, lang, Buffer.from(e.delta, "base64"), true);
    } else if (e.type === "session.output_transcript.delta") {
      toListeners(ev, lang, JSON.stringify({ type: "caption", kind: "translated", delta: e.delta || "" }), false);
      if (ev.speaker) send(ev.speaker, { type: "caption", kind: "translated", lang, delta: e.delta || "" });
    } else if (e.type === "session.input_transcript.delta") {
      if (ev.speaker) send(ev.speaker, { type: "caption", kind: "source", delta: e.delta || "" });
      toListeners(ev, lang, JSON.stringify({ type: "caption", kind: "source", delta: e.delta || "" }), false);
    } else if (e.type === "error") {
      console.error(`[evento ${ev.id}] erro API ${lang}:`, e.error?.message || e);
      if (ev.speaker) send(ev.speaker, { type: "error", message: e.error?.message || "Erro na API de tradução." });
    }
  });
  ws.on("close", () => { session.ready = false; ev.sessions.delete(lang); broadcastStatus(ev); });
  ws.on("error", (err) => console.error(`[evento ${ev.id}] WS API ${lang}:`, err.message));
  return session;
}
function closeSessions(ev) {
  for (const s of ev.sessions.values()) { try { s.ws?.close(); } catch {} }
  ev.sessions.clear();
}
function speakerAudio(ev, buf) {
  ev.audioBytes += buf.length;
  for (const lang of ev.languages) {
    const s = openSession(ev, lang);
    if (MOCK) {
      // Validação sem API: devolve o próprio áudio com 300 ms de atraso
      // e uma legenda falsa, só para provar o caminho ponta a ponta.
      setTimeout(() => toListeners(ev, lang, buf, true), 300);
      if (!s.mockCaptionSent) {
        s.mockCaptionSent = true;
        toListeners(ev, lang, JSON.stringify({ type: "caption", kind: "translated", delta: "[mock] áudio de teste recebido — ligue a API real para traduzir. " }), false);
      }
    } else if (s.ready && s.ws?.readyState === WebSocket.OPEN) {
      s.ws.send(JSON.stringify({ type: "session.input_audio_buffer.append", audio: buf.toString("base64") }));
    }
  }
}

// --- HTTP ---
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/health") return json(res, 200, { ok: true, mock: MOCK, keyConfigured: Boolean(API_KEY), events: events.size });
    if (url.pathname === "/api/config") return json(res, 200, { mock: MOCK, languages: LANGUAGES, adminRequired: Boolean(ADMIN_TOKEN) });
    if (url.pathname === "/api/events" && req.method === "GET") {
      return json(res, 200, [...events.values()].map(stats));
    }
    if (url.pathname === "/api/events" && req.method === "POST") {
      if (ADMIN_TOKEN && req.headers["x-admin-token"] !== ADMIN_TOKEN) return json(res, 401, { error: "Token de admin inválido." });
      if (events.size >= MAX_EVENTS) return json(res, 429, { error: `Limite de ${MAX_EVENTS} eventos simultâneos atingido.` });
      const body = await readJson(req);
      const languages = (Array.isArray(body.languages) ? body.languages : ["en"]).filter((l) => LANGUAGES[l]);
      if (!languages.length) return json(res, 400, { error: "Escolha ao menos um idioma válido." });
      const ev = {
        id: id(), name: String(body.name || "Evento sem nome").slice(0, 80), languages,
        speakerToken: token(), createdAt: new Date().toISOString(),
        speaker: null, listeners: new Set(), sessions: new Map(), audioBytes: 0,
      };
      events.set(ev.id, ev);
      console.log(`[evento ${ev.id}] criado "${ev.name}" idiomas=${languages.join(",")}`);
      return json(res, 201, {
        ...stats(ev), speakerToken: ev.speakerToken,
        speakerPath: `/palestrante.html?event=${ev.id}&token=${ev.speakerToken}`,
        listenerPaths: Object.fromEntries(languages.map((l) => [l, `/ouvinte.html?event=${ev.id}&lang=${l}`])),
      });
    }
    const del = url.pathname.match(/^\/api\/events\/([a-f0-9]+)$/);
    if (del && req.method === "DELETE") {
      const ev = events.get(del[1]);
      if (!ev) return json(res, 404, { error: "Evento não encontrado." });
      if (req.headers["x-speaker-token"] !== ev.speakerToken && (!ADMIN_TOKEN || req.headers["x-admin-token"] !== ADMIN_TOKEN)) {
        return json(res, 401, { error: "Sem permissão para encerrar este evento." });
      }
      closeSessions(ev);
      ev.speaker?.close();
      for (const l of ev.listeners) l.ws.close();
      events.delete(ev.id);
      return json(res, 200, { ok: true });
    }
    if (req.method === "GET") {
      const path = url.pathname === "/" ? "/index.html" : url.pathname;
      const file = normalize(join(publicDir, path));
      if (!file.startsWith(publicDir)) return json(res, 403, { error: "Proibido." });
      const content = await readFile(file);
      res.writeHead(200, { "Content-Type": MIME[extname(file)] || "application/octet-stream" });
      return res.end(content);
    }
    return json(res, 404, { error: "Não encontrado." });
  } catch (err) {
    if (err.code === "ENOENT") return json(res, 404, { error: "Não encontrado." });
    console.error(err);
    return json(res, 500, { error: "Erro interno." });
  }
});

// --- WebSocket ---
const wss = new WebSocketServer({ noServer: true });
server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url, "http://localhost");
  const ev = events.get(url.searchParams.get("event") || "");
  if (!ev || !["/ws/speaker", "/ws/listener"].includes(url.pathname)) { socket.destroy(); return; }
  if (url.pathname === "/ws/speaker" && url.searchParams.get("token") !== ev.speakerToken) { socket.destroy(); return; }
  const lang = url.searchParams.get("lang") || ev.languages[0];
  if (url.pathname === "/ws/listener" && !ev.languages.includes(lang)) { socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, (ws) => {
    if (url.pathname === "/ws/speaker") {
      ev.speaker?.close();
      ev.speaker = ws;
      for (const l of ev.languages) {
        const s = openSession(ev, l);
        if (s.error) send(ws, { type: "error", message: s.error });
      }
      send(ws, { type: "ready", mock: MOCK, languages: ev.languages });
      broadcastStatus(ev);
      ws.on("message", (data, isBinary) => { if (isBinary) speakerAudio(ev, data); });
      ws.on("close", () => { if (ev.speaker === ws) ev.speaker = null; closeSessions(ev); broadcastStatus(ev); });
    } else {
      const listener = { ws, lang };
      ev.listeners.add(listener);
      send(ws, { type: "ready", mock: MOCK, lang, eventName: ev.name });
      broadcastStatus(ev);
      ws.on("close", () => { ev.listeners.delete(listener); broadcastStatus(ev); });
    }
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Tradução ao vivo em http://localhost:${PORT} (mock=${MOCK}, chave=${API_KEY ? "ok" : "ausente"})`);
});
