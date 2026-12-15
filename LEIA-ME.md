# Tradução ao vivo — serviço em contêiner

Serviço de tradução simultânea para **vários eventos ao mesmo tempo, em
locais diferentes**. Cada evento é isolado: 1 palestrante, 1 sessão de
tradução por idioma, ouvintes no celular com fone + legenda.

Roda primeiro no seu Mac em contêiner Docker; depois de validar, o
mesmo contêiner sobe numa VPS sem mudar o código.

## Como funciona

```
Palestrante (página + microfone)
   │ áudio PCM 24 kHz via WebSocket
   ▼
Contêiner (este serviço)
   │ 1 sessão por evento+idioma
   ▼
API gpt-realtime-translate (OpenAI)
   │ áudio traduzido + legendas
   ▼
Ouvintes (página no celular, por idioma)
```

- Painel (`/`): cria eventos, mostra links, ouvintes e custo estimado.
- Palestrante (`/palestrante.html?event=...&token=...`): link com token,
  só quem tem ele fala no evento.
- Ouvinte (`/ouvinte.html?event=...&lang=en`): link público do evento,
  é esse que vira QR code.

## Rodar no Mac (Docker)

1. Instale o **Docker Desktop** (docker.com) e abra o app uma vez.
2. Descompacte esta pasta, abra o Terminal dentro dela e rode:

   ```
   docker compose up --build
   ```

3. Abra http://localhost:3000 — deve aparecer o painel em **modo mock**.
4. Valide o fluxo sem gastar nada (mock):
   - Crie um evento "Teste" com inglês.
   - Abra o link do palestrante numa aba e o do ouvinte em outra
     (ou no celular, trocando `localhost` pelo IP do Mac na rede,
     ex.: `http://192.168.0.10:3000/ouvinte.html?...`).
   - No ouvinte, toque **Ouvir tradução** (fone de ouvido!).
   - No palestrante, **Começar a falar** e fale: o ouvinte deve ouvir
     sua voz com ~0,3 s de atraso e ver a legenda "[mock]".
   - Crie um segundo evento e confirme que os áudios não se misturam.
5. Para parar: `Ctrl+C` no Terminal (ou `docker compose down`).

## Ligar a tradução real

1. Crie uma chave em https://platform.openai.com/api-keys (API paga por
   uso, ~US$ 0,034/min por idioma; diferente da assinatura ChatGPT).
2. Na pasta, copie `.env.example` para `.env` e preencha:

   ```
   MOCK_TRANSLATION=0
   OPENAI_API_KEY=sua-chave
   ```

   Nunca envie a chave por chat/print nem suba o `.env` para o Git.
3. `docker compose up --build` de novo. O painel mostra "Modo real".
4. Repita o teste falando português: o ouvinte em inglês deve ouvir a
   tradução poucos segundos atrás de você, com legenda.

Sem Docker, também roda direto com Node 20+: `npm install && npm start`
(mock: `MOCK_TRANSLATION=1 npm start`). Testes: `npm test`.

## Depois: subir para uma VPS

O mesmo `docker compose up -d --build` funciona na VPS. Antes de abrir
para o público, três coisas são obrigatórias:

1. **HTTPS com domínio** (ex.: Caddy na frente do contêiner, que emite
   certificado automático). Microfone no navegador só funciona em
   `localhost` ou HTTPS — sem isso, palestrante fora da sua máquina
   não consegue falar.
2. **ADMIN_TOKEN forte no `.env`** da VPS: sem ele, qualquer pessoa que
   achar o painel cria eventos e gasta sua chave de API.
3. **Limites**: `MAX_EVENTS` conforme seu plano/limite de sessões
   simultâneas da OpenAI; acompanhar minutos por evento no painel.

Evoluções previstas (sem mudar o modelo de eventos): QR code no painel,
gravação/transcrição pós-evento, segundo provedor de tradução como
reserva, e troca do transporte de áudio por SFU (LiveKit) se um evento
precisar de muitos ouvintes.

## Limites honestos desta versão

- Ouvintes por evento: poucos (áudio PCM sem compressão, ~48 KB/s por
  ouvinte). Para dezenas/centenas no mesmo evento, entra o SFU.
- Eventos simultâneos: limitado por `MAX_EVENTS` e pelo limite de
  sessões concorrentes da sua conta OpenAI — confirme esse limite
  antes de prometer escala.
- A voz traduzida acompanha tom/ritmo do palestrante; não é clone de voz.
- Sessões da API duram no máximo ~60 min; evento longo = reconectar.
- Estado em memória: reiniciar o contêiner apaga os eventos criados.
