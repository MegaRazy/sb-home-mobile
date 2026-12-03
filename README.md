# SB Home Mobile

Extensão third-party para **SillyBunny** (fork do SillyTavern) que substitui a home/welcome panel por uma **home mobile-first**: lista de chats infinita, fixados primeiro, seletor rápido de persona e busca.

![mobile](https://img.shields.io/badge/mobile-first-390px-blue) ![SillyBunny](https://img.shields.io/badge/SillyBunny-compatible-brightgreen)

## O que faz

- **Lista de chats como tela principal** — aparece primeiro no celular, no lugar dos 3 botões gigantes (Full/Compact/List) e dos cards que empurravam os chats pra baixo.
- **Infinite scroll real** — carrega em lotes de 20 via `IntersectionObserver`, conforme você desce. Nunca carrega tudo de uma vez.
- **Ordem**: chats **fixados (📌) primeiro**, depois por **última mensagem (mais recente em cima)**. O pin usa o mesmo armazenamento do core (`pinnedChats`), então é compatível com a home nativa.
- **Abrir chat com 1 toque** — individuals e grupos.
- **Busca** por nome do chat/personagem/última mensagem + **filtros** Todos / Individuais / Grupos.
- **Seletor rápido de persona** no header (avatar + nome) → bottom sheet pra trocar de persona na hora.
- Tema usa só os tokens do SillyBunny (`--sb-*`, `--SmartTheme*`) — respeita qualquer tema que você usar. Touch targets de 44px, safe-area, sem scroll horizontal no mobile.

## Instalação

1. Baixe/copie esta pasta para `data/<seu-usuario>/extensions/sb-home-mobile/` do seu SillyBunny (ex.: `data/megarazy/extensions/sb-home-mobile/`).
2. Recarregue a página (F5). A extensão ativa sozinha (não precisa mexer em settings).
3. A home nova aparece quando nenhum chat está aberto. O botão Home (`#sb-home-toggle`) continua funcionando.

## Como funciona (técnico)

- `manifest.json` com `hooks: { activate: "sbhmActivate" }` — o loader injeta `index.js` como ES module.
- No `APP_READY`, adiciona a classe `sbhm-active` no `<body>` (CSS esconde `.welcomePanel`) e injeta `#sbhm-home` dentro de `#chat`.
- Dados: `POST /api/chats/recent { max: 9999, pinned, previewMessages: 1 }` + ordenação client-side (pinned → `last_mes` desc) + paginação local de 20 em 20 no sentinel.
- Abrir chat espelha o fluxo nativo: `selectCharacterById` + `setActiveCharacter` + `openCharacterChat(file)`; grupos: `openGroupById` + `setActiveGroup` + `openGroupChat`.
- Persona: lê `power_user.personas`/`persona_descriptions`, troca com `setUserAvatar(id)` e ouve `PERSONA_CHANGED`.
- Refresh automático em `CHAT_CREATED/DELETED`, `MESSAGE_SENT/RECEIVED` (debounce 800ms) e `MutationObserver` em `#chat`.

## Testado em

SillyBunny (release) via clone local em porta isolada — desktop 1440px e mobile 390x844, com 41 chats de teste validando o infinite scroll, busca, filtros, pin e abertura de chat.

## Licença

MIT
