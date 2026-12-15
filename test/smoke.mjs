// Teste ponta a ponta em modo mock: cria 2 eventos simultâneos,
// conecta palestrante+ouvinte em cada um e confere que o áudio chega
// só no evento certo (isolamento) com legenda.
import { spawn } from "node:child_process";
import WebSocket from "ws";

const PORT = 3210;
const base = `http://127.0.0.1:${PORT}`;
const server = spawn("node", ["src/server.mjs"], {
  env: { ...process.env, PORT: String(PORT), MOCK_TRANSLATION: "1" },
  stdio: "inherit",
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function assert(cond, msg) { if (!cond) throw new Error("FALHOU: " + msg); console.log("ok -", msg); }

try {
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base + "/health")).ok) break; } catch {}
    await sleep(100);
  }
  const mk = async (name) => {
    const r = await fetch(base + "/api/events", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, languages: ["en"] }),
    });
    assert(r.status === 201, `criou evento ${name}`);
    return r.json();
  };
  const a = await mk("Evento A");
  const b = await mk("Evento B");

  const listen = (ev) => new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws/listener?event=${ev.id}&lang=en`);
    const got = { audio: 0, caption: "" };
    ws.on("message", (d, isBinary) => {
      if (isBinary) got.audio += d.length;
      else { const m = JSON.parse(d.toString()); if (m.type === "caption") got.caption += m.delta; }
    });
    ws.on("open", () => resolve({ ws, got }));
  });
  const la = await listen(a);
  const lb = await listen(b);

  const speaker = new WebSocket(`ws://127.0.0.1:${PORT}/ws/speaker?event=${a.id}&token=${a.speakerToken}`);
  await new Promise((r) => speaker.on("open", r));
  const pcm = Buffer.alloc(4800); // 100 ms de PCM16 24 kHz
  for (let i = 0; i < 10; i++) { speaker.send(pcm); await sleep(50); }
  await sleep(800);

  assert(la.got.audio >= 48000, `ouvinte A recebeu o áudio (${la.got.audio} bytes)`);
  assert(la.got.caption.includes("[mock]"), "ouvinte A recebeu legenda mock");
  assert(lb.got.audio === 0, "ouvinte B não recebeu nada (isolamento entre eventos)");

  const bad = new WebSocket(`ws://127.0.0.1:${PORT}/ws/speaker?event=${a.id}&token=errado`);
  const rejected = await new Promise((resolve) => {
    bad.on("open", () => resolve(false));
    bad.on("error", () => resolve(true));
    setTimeout(() => resolve(bad.readyState !== WebSocket.OPEN), 1000);
  });
  assert(rejected, "palestrante com token errado é recusado");

  const list = await (await fetch(base + "/api/events")).json();
  assert(list.length === 2, "painel lista os 2 eventos simultâneos");
  console.log("\nTodos os testes passaram.");
} finally {
  server.kill();
}
