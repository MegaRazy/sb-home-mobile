/**
 * SB Home Mobile — third-party extension for SillyBunny
 * Mobile-first home: infinite chat list (pinned first, then last message),
 * quick persona switcher, filters. Replaces the welcome panel visually.
 */
import { getContext, extension_settings } from '../../../extensions.js';
import { eventSource, event_types } from '../../../events.js';
import { getRequestHeaders, getThumbnailUrl, saveSettingsDebounced, system_avatar, characters, selectCharacterById, setActiveCharacter, openCharacterChat, setActiveGroup, getCurrentChatId } from '../../../../script.js';
import { groups, openGroupById, openGroupChat } from '../../../group-chats.js';
import { accountStorage } from '../../../util/AccountStorage.js';
import { setUserAvatar, user_avatar } from '../../../personas.js';
import { power_user } from '../../../power-user.js';

const EXT_NAME = 'sb-home-mobile';
const PAGE_SIZE = 20;
const PIN_KEY = 'pinnedChats';
const ORG_KEY = 'personaOrg'; // { folders: {name: {desc, order}}, map: {avatarId: [folder,...]}, tags: [{id,name,color}], tagMap: {avatarId: [tagId,...]}, folderOrder: [name,...] }
const ORG_FILE = 'sbhm-persona-org.json'; // arquivo externo em user/files (item 5: tira do settings.json)
const ORG_URL = '/user/files/' + ORG_FILE; // servido estaticamente por /user/files/*
let orgExternal = null;   // cache do arquivo externo
let orgExternalLoaded = false;

// ---------- state ----------
let ctx = null;
let root = null;            // #sbhm-home
let listEl = null;
let sentinel = null;
let personaBtn = null;
let personaSheet = null;
let searchInput = null;
let filterBar = null;
let observer = null;
function freshSignal() {
    if (renderAbort) renderAbort.abort();
    renderAbort = new AbortController();
    return renderAbort.signal;
}
let renderAbort = null; // AbortController dos listeners da seção atual (item 6: sem vazamento)
let allChats = [];          // full sorted list from server
let renderedCount = 0;
let loading = false;
let filter = 'all';         // all | individual | group
let query = '';
let pinnedSet = new Set();

function settings() {
    extension_settings[EXT_NAME] ??= {
        enabled: true,
        pageSize: PAGE_SIZE,
        // v4: toggles de performance + persistência externa
        perfMode: false,        // item 2: modo leve global
        hud: false,             // item 3: HUD de performance
        pruneBtn: true,         // item 4: botão prune DOM no chat
        externalOrg: false,     // item 5: personaOrg em arquivo externo
    };
    const s = extension_settings[EXT_NAME];
    if (s.perfMode === undefined) s.perfMode = false;
    if (s.hud === undefined) s.hud = false;
    if (s.pruneBtn === undefined) s.pruneBtn = true;
    if (s.externalOrg === undefined) s.externalOrg = false;
    return s;
}

// ---------- pinned ----------
function loadPinnedSet() {
    pinnedSet = new Set();
    try {
        const raw = accountStorage.getItem(PIN_KEY);
        const obj = raw ? JSON.parse(raw) : {};
        for (const key of Object.keys(obj)) pinnedSet.add(key);
    } catch { /* ignore */ }
}
function pinKeyOf(chat) {
    const owner = chat.group ? `group_${chat.group}` : `char_${chat.avatar || ''}`;
    return `${owner}_${chat.file_name}`;
}
function isPinned(chat) { return pinnedSet.has(pinKeyOf(chat)); }

function togglePin(chat, ev) {
    ev.stopPropagation();
    loadPinnedSet();
    const key = pinKeyOf(chat);
    let obj;
    try { obj = JSON.parse(accountStorage.getItem(PIN_KEY) || '{}'); } catch { obj = {}; }
    if (obj[key]) delete obj[key]; else obj[key] = { file_name: chat.file_name, avatar: chat.avatar || undefined, group: chat.group || undefined };
    accountStorage.setItem(PIN_KEY, JSON.stringify(obj));
    loadPinnedSet();
    sortAndRender(true);
}

// ---------- data ----------
async function fetchAllChats() {
    loadPinnedSet();
    const pinnedArr = [...pinnedSet].map(k => {
        // rebuild minimal pinned entries compatible with server matcher
        const m = k.match(/^(group_.+?|char_.+?)_(.+)$/);
        if (!m) return null;
        const [, owner, file] = m;
        if (owner.startsWith('group_')) return { file_name: file, group: owner.slice(6) };
        return { file_name: file, avatar: owner.slice(5) };
    }).filter(Boolean);

    const resp = await fetch('/api/chats/recent', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({ max: 9999, pinned: pinnedArr, metadata: false, previewMessages: 1 }),
        cache: 'no-cache',
    });
    if (!resp.ok) throw new Error('recent failed ' + resp.status);
    return resp.json();
}

function tsOf(chat) {
    const v = chat.last_mes;
    if (!v) return 0;
    if (typeof v === 'number') return v;
    const t = Date.parse(v);
    return Number.isNaN(t) ? 0 : t;
}

function sortChats(chats) {
    return chats.sort((a, b) => {
        const pa = isPinned(a), pb = isPinned(b);
        if (pa && !pb) return -1;
        if (!pa && pb) return 1;
        return tsOf(b) - tsOf(a);
    });
}

function matchesFilter(chat) {
    if (filter === 'individual' && chat.group) return false;
    if (filter === 'group' && !chat.group) return false;
    if (query) {
        const hay = `${chat.file_name} ${chat.mes || ''} ${chat.avatar || ''} ${chat.group || ''}`.toLowerCase();
        if (!hay.includes(query)) return false;
    }
    return true;
}

// ---------- render ----------
function avatarUrl(chat) {
    if (chat.group) return getThumbnailUrl('group', chat.group);
    if (chat.avatar) return getThumbnailUrl('avatar', chat.avatar);
    return system_avatar;
}

function fmtDate(chat) {
    const t = tsOf(chat);
    if (!t) return '';
    const d = new Date(t);
    const now = new Date();
    const sameDay = d.toDateString() === now.toDateString();
    if (sameDay) return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    return d.toLocaleDateString([], { day: '2-digit', month: '2-digit' });
}

function chatTitle(chat) {
    return (chat.file_name || '').replace(/\.jsonl$/, '');
}
function chatSub(chat) {
    if (chat.group) return 'Grupo';
    return chat.avatar ? chat.avatar.replace(/\.png$/i, '') : '';
}

function makeChatEl(chat, sig) {
    const el = document.createElement('article');
    el.className = 'sbhm-chat' + (isPinned(chat) ? ' sbhm-pinned' : '') + (chat.group ? ' sbhm-group' : '');
    el.dataset.file = chat.file_name;
    if (chat.avatar) el.dataset.avatar = chat.avatar;
    if (chat.group) el.dataset.group = chat.group;

    const img = document.createElement('img');
    img.className = 'sbhm-avatar';
    img.src = avatarUrl(chat);
    img.loading = 'lazy';
    img.alt = '';

    const body = document.createElement('div');
    body.className = 'sbhm-chat-body';
    const top = document.createElement('div');
    top.className = 'sbhm-chat-top';
    const name = document.createElement('span');
    name.className = 'sbhm-chat-name';
    name.textContent = chatTitle(chat);
    const date = document.createElement('span');
    date.className = 'sbhm-chat-date';
    date.textContent = fmtDate(chat);
    top.append(name, date);
    const preview = document.createElement('div');
    preview.className = 'sbhm-chat-preview';
    const sub = document.createElement('span');
    sub.className = 'sbhm-chat-sub';
    sub.textContent = chatSub(chat);
    const mes = document.createElement('span');
    mes.className = 'sbhm-chat-mes';
    mes.textContent = (chat.mes || '').slice(0, 80);
    preview.append(sub, mes);
    body.append(top, preview);

    const pin = document.createElement('button');
    pin.className = 'sbhm-pin';
    pin.type = 'button';
    pin.title = isPinned(chat) ? 'Desafixar' : 'Fixar';
    pin.textContent = isPinned(chat) ? '📌' : '📍';
    pin.addEventListener('click', (e) => togglePin(chat, e), { signal: sig });

    el.append(img, body, pin);
    el.addEventListener('click', () => openChat(chat), { signal: sig });
    return el;
}

async function openChat(chat) {
    try {
        if (chat.group) {
            // mirror openRecentGroupChat (welcome-screen.js:2143)
            const group = groups.find(x => x.id === chat.group);
            if (!group) { console.error('[sbhm] group not found', chat.group); return; }
            const selected = await openGroupById(chat.group);
            if (!selected) return;
            setActiveGroup(chat.group);
            saveSettingsDebounced();
            if (getCurrentChatId() !== chat.file_name) await openGroupChat(chat.group, chat.file_name);
        } else {
            // mirror openRecentCharacterChat (welcome-screen.js:2008); chat.avatar is the .png file name
            const avatarId = chat.avatar;
            const characterId = characters.findIndex(x => x.avatar === avatarId);
            if (characterId === -1) { console.error('[sbhm] character not found', avatarId); return; }
            const selected = await selectCharacterById(characterId);
            if (!selected) return;
            setActiveCharacter(avatarId);
            saveSettingsDebounced();
            if (getCurrentChatId() !== chat.file_name) await openCharacterChat(chat.file_name);
        }
    } catch (e) { console.error('[sbhm] openChat', e); }
}

function sortAndRender(reset = false) {
    const filtered = sortChats([...allChats]).filter(matchesFilter);
    if (reset) {
        listEl.replaceChildren();
        renderedCount = 0;
    }
    renderMore(filtered);
}

function renderMore(filteredList) {
    const sig = freshSignal();
    const size = settings().pageSize || PAGE_SIZE;
    const slice = filteredList.slice(renderedCount, renderedCount + size);
    const frag = document.createDocumentFragment();
    for (const c of slice) frag.appendChild(makeChatEl(c));
    listEl.appendChild(frag);
    renderedCount += slice.length;
    updateSentinel(filteredList);
}

function updateSentinel(filteredList) {
    const hasMore = renderedCount < filteredList.length;
    if (sentinel) sentinel.style.display = hasMore && !loading ? '' : 'none';
    const empty = document.querySelector('.sbhm-empty');
    if (empty) empty.style.display = filteredList.length === 0 ? '' : 'none';
}

async function loadMore() {
    if (loading) return;
    const filtered = sortChats([...allChats]).filter(matchesFilter);
    if (renderedCount >= filtered.length) { updateSentinel(filtered); return; }
    loading = true;
    updateSentinel(filtered);
    try {
        // small delay so spinner is visible on fast networks
        await new Promise(r => setTimeout(r, 120));
        renderMore(filtered);
    } finally {
        loading = false;
        updateSentinel(filtered);
    }
}

async function refresh() {
    try {
        allChats = await fetchAllChats();
        sortAndRender(true);
    } catch (e) {
        console.error('[sbhm] refresh', e);
        const empty = listEl.querySelector('.sbhm-empty') || (() => { const d = document.createElement('div'); d.className = 'sbhm-empty'; listEl.appendChild(d); return d; })();
        empty.textContent = 'Erro ao carregar chats.';
        empty.style.display = '';
    }
}

// ---------- persona org (folders + tags, migrated from PersonaTools) ----------
function org() {
    const s = settings();
    if (s.externalOrg && orgExternal) return orgExternal;
    if (!s[ORG_KEY]) {
        // one-time migration from PersonaTools extension settings if present
        const pt = extension_settings['PersonaTools'] || {};
        const folders = {};
        const folderOrder = Array.isArray(pt.folderOrder) && pt.folderOrder.length ? pt.folderOrder : [];
        const seen = new Set(folderOrder);
        for (const [id, arr] of Object.entries(pt.personaGroups || {})) {
            for (const f of arr || []) if (!seen.has(f)) { folderOrder.push(f); seen.add(f); }
        }
        for (const f of folderOrder) folders[f] = { desc: pt.folderDescriptions?.[f] || '' };
        s[ORG_KEY] = {
            folders, folderOrder,
            map: { ...(pt.personaGroups || {}) },
            tags: (pt.persona_tags || []).map(t => ({ id: t.id, name: t.name, color: t.color || '#888888' })),
            tagMap: { ...(pt.persona_tag_map || {}) },
        };
    }
    const o = s[ORG_KEY];
    o.folders ??= {}; o.folderOrder ??= []; o.map ??= {}; o.tags ??= []; o.tagMap ??= {};
    return o;
}
async function saveOrg(o = org()) {
    const s = settings();
    if (s.externalOrg) {
        orgExternal = o;
        try {
            const b64 = btoa(unescape(encodeURIComponent(JSON.stringify(o))));
            const r = await fetch('/api/files/upload', {
                method: 'POST', headers: getRequestHeaders(),
                body: JSON.stringify({ name: ORG_FILE, data: b64 }),
            });
            if (!r.ok) throw new Error('upload ' + r.status);
        } catch (e) {
            console.warn('[sbhm] save org file falhou, fallback p/ settings', e);
            s[ORG_KEY] = o; saveSettingsDebounced();
        }
    } else {
        s[ORG_KEY] = o;
        saveSettingsDebounced();
    }
}
async function loadOrgExternal() {
    if (!settings().externalOrg) return null;
    if (orgExternalLoaded) return orgExternal;
    orgExternalLoaded = true;
    try {
        const r = await fetch(ORG_URL, { cache: 'no-cache' });
        if (r.ok) { orgExternal = await r.json(); return orgExternal; }
    } catch (e) { console.warn('[sbhm] load org file falhou', e); }
    return null;
}
// Migração: se externalOrg ligado e arquivo externo ainda não existe, copia do settings e salva no arquivo
async function ensureOrgExternal() {
    const s = settings();
    if (!s.externalOrg) return;
    const ext = await loadOrgExternal();
    if (!ext && s[ORG_KEY] && (Object.keys(s[ORG_KEY].map || {}).length || (s[ORG_KEY].folderOrder || []).length)) {
        await saveOrg(s[ORG_KEY]);
        console.log('[sbhm] personaOrg migrado para arquivo externo');
    }
}

function personaAvatarUrl(id) {
    // /User Avatars/<id> is the same URL the native SB persona picker uses (sillybunny-tabs.js)
    return `/User Avatars/${encodeURIComponent(id)}`;
}
function tagById(o, id) { return o.tags.find(t => t.id === id); }
function foldersOf(o, id) { return o.map[id] || []; }
function tagsOf(o, id) { return (o.tagMap[id] || []).map(tid => tagById(o, tid)).filter(Boolean); }
function contrastOn(hex) {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
    if (!m) return '#fff';
    const r = parseInt(m[1].slice(0, 2), 16), g = parseInt(m[1].slice(2, 4), 16), b = parseInt(m[1].slice(4, 6), 16);
    return (0.299 * r + 0.587 * g + 0.114 * b) > 150 ? '#111' : '#fff';
}
function newId(prefix) { return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`; }

function addFolder(o, name) {
    name = String(name || '').trim();
    if (!name) return null;
    if (!o.folders[name]) { o.folders[name] = { desc: '' }; if (!o.folderOrder.includes(name)) o.folderOrder.push(name); }
    saveOrg();
    return name;
}
function removeFolder(o, name) {
    delete o.folders[name];
    o.folderOrder = o.folderOrder.filter(f => f !== name);
    for (const id of Object.keys(o.map)) { o.map[id] = (o.map[id] || []).filter(f => f !== name); if (!o.map[id].length) delete o.map[id]; }
    saveOrg();
}
function assignFolder(o, avatarId, folderName) {
    const arr = o.map[avatarId] || (o.map[avatarId] = []);
    if (!arr.includes(folderName)) { arr.push(folderName); saveOrg(); }
}
function unassignFolder(o, avatarId, folderName) {
    const arr = o.map[avatarId];
    if (arr) { o.map[avatarId] = arr.filter(f => f !== folderName); if (!o.map[avatarId].length) delete o.map[avatarId]; saveOrg(); }
}
function addTag(o, name, color) {
    name = String(name || '').trim();
    if (!name) return null;
    const tag = { id: newId('tag'), name, color: color || randomColor() };
    o.tags.push(tag);
    saveOrg();
    return tag;
}
function removeTag(o, tagId) {
    o.tags = o.tags.filter(t => t.id !== tagId);
    for (const id of Object.keys(o.tagMap)) { o.tagMap[id] = (o.tagMap[id] || []).filter(t => t !== tagId); if (!o.tagMap[id].length) delete o.tagMap[id]; }
    saveOrg();
}
function assignTag(o, avatarId, tagId) {
    const arr = o.tagMap[avatarId] || (o.tagMap[avatarId] = []);
    if (!arr.includes(tagId)) { arr.push(tagId); saveOrg(); }
}
function unassignTag(o, avatarId, tagId) {
    const arr = o.tagMap[avatarId];
    if (arr) { o.tagMap[avatarId] = arr.filter(t => t !== tagId); if (!o.tagMap[avatarId].length) delete o.tagMap[avatarId]; saveOrg(); }
}
function randomColor() {
    const palette = ['#e74c3c','#e67e22','#f1c40f','#2ecc71','#1abc9c','#3498db','#9b59b6','#e84393','#ff6b81','#54a0ff','#5f27cd','#00d2d3','#ff9f43','#10ac84','#ee5253'];
    return palette[Math.floor(Math.random() * palette.length)];
}

// ---------- persona ----------
function currentPersonaName() {
    const id = user_avatar;
    return power_user?.personas?.[id] || id || 'Persona';
}

function updatePersonaBtn() {
    if (!personaBtn) return;
    const id = user_avatar;
    const img = personaBtn.querySelector('img');
    if (img) img.src = id ? personaAvatarUrl(id) : system_avatar;
    personaBtn.querySelector('.sbhm-persona-name').textContent = currentPersonaName();
}


// ---------- persona sheet v2 (folders + tags, mobile-first) ----------
let sheetState = { folder: null, query: '', activeTags: new Set() };
let sheetPanel = null;
let listBox = null;

function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
}

function inlinePrompt(placeholder, onSubmit) {
    const row = el('div', 'sbhm-inline-prompt');
    const input = el('input', 'sbhm-inline-input');
    input.type = 'text';
    input.placeholder = placeholder;
    input.setAttribute('aria-label', placeholder);
    const ok = el('button', 'sbhm-mini-btn', 'OK');
    ok.type = 'button';
    const cancel = el('button', 'sbhm-mini-btn ghost', '✕');
    cancel.type = 'button';
    const done = () => { const v = input.value.trim(); row.remove(); if (v) onSubmit(v); };
    ok.addEventListener('click', done);
    cancel.addEventListener('click', () => row.remove());
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') done(); e.stopPropagation(); });
    row.append(input, ok, cancel);
    sheetPanel.prepend(row);
    input.focus();
}

function personaSortKey(o, personas, id) {
    const name = (personas[id] || '').trim();
    if (name && name !== '[Unnamed Persona]') return name.toLocaleLowerCase();
    const desc = power_user?.persona_descriptions?.[id];
    return String(desc?.title || desc?.description || id).toLocaleLowerCase();
}

function filteredPersonaIds() {
    const o = org();
    const personas = power_user?.personas || {};
    let ids = Object.keys(personas).filter(id => id === user_avatar || (personas[id] && personas[id] !== '[Unnamed Persona]'));
    if (sheetState.folder) {
        ids = ids.filter(id => (o.map[id] || []).includes(sheetState.folder));
    } else {
        // personas dentro de pasta só aparecem dentro da pasta
        ids = ids.filter(id => !(o.map[id] || []).length);
    }
    if (sheetState.activeTags.size) ids = ids.filter(id => [...sheetState.activeTags].every(t => (o.tagMap[id] || []).includes(t)));
    if (sheetState.query) {
        ids = ids.filter(id => {
            const hay = `${personas[id]} ${power_user?.persona_descriptions?.[id]?.title || ''} ${power_user?.persona_descriptions?.[id]?.description || ''} ${foldersOf(o, id).join(' ')} ${tagsOf(o, id).map(t => t.name).join(' ')}`.toLowerCase();
            return hay.includes(sheetState.query);
        });
    }
    // ordem alfabética: nome; se nome igual/vazio, usa descrição
    return ids.sort((a, b) => {
        const ka = personaSortKey(o, personas, a), kb = personaSortKey(o, personas, b);
        if (ka !== kb) return ka < kb ? -1 : 1;
        return a < b ? -1 : 1;
    });
}

function renderList() {
    if (!listBox) return;
    const o = org();
    const personas = power_user?.personas || {};
    const ids = filteredPersonaIds();
    const sig = freshSignal();
    listBox.replaceChildren();
    if (!ids.length) {
        listBox.appendChild(el('div', 'sbhm-sheet-empty', (sheetState.query || sheetState.folder || sheetState.activeTags.size) ? 'Nada encontrado.' : 'Nenhuma persona criada.'));
        return;
    }
    for (const id of ids) listBox.appendChild(makePersonaItem(o, personas, id, sig));
}

function makePersonaItem(o, personas, id, sig) {
    const item = el('div', 'sbhm-sheet-item' + (id === user_avatar ? ' sbhm-active' : ''));
    const btn = el('button', 'sbhm-sheet-main');
    btn.type = 'button';
    const img = document.createElement('img');
    img.src = personaAvatarUrl(id);
    img.alt = '';
    img.loading = 'lazy';
    img.addEventListener('error', () => { img.src = system_avatar; }, { once: true });
    const txt = el('div', 'sbhm-sheet-txt');
    txt.appendChild(el('span', 'sbhm-sheet-name', personas[id] || id));
    const desc = power_user?.persona_descriptions?.[id]?.title || power_user?.persona_descriptions?.[id]?.description || '';
    if (desc) txt.appendChild(el('small', 'sbhm-sheet-desc', String(desc)));
    const chips = el('div', 'sbhm-item-chips');
    for (const t of tagsOf(o, id)) {
        const c = el('span', 'sbhm-tag-chip sm', t.name);
        c.style.background = t.color;
        c.style.color = contrastOn(t.color);
        chips.appendChild(c);
    }
    for (const f of foldersOf(o, id)) chips.appendChild(el('span', 'sbhm-folder-chip', '📁 ' + f));
    if (chips.childNodes.length) txt.appendChild(chips);
    btn.append(img, txt);
    btn.addEventListener('click', async () => {
        try { await setUserAvatar(id); } catch (e) { console.error('[sbhm] persona', e); }
        updatePersonaBtn();
        closePersonaSheet();
    }, { signal: sig });

    const more = el('button', 'sbhm-more', '⋯');
    more.type = 'button';
    more.title = 'Organizar persona';
    more.setAttribute('aria-label', 'Organizar persona');
    more.addEventListener('click', (e) => {
        e.stopPropagation();
        const existing = item.querySelector('.sbhm-item-menu');
        if (existing) { existing.remove(); return; }
        item.appendChild(buildItemMenu(o, id));
    }, { signal: sig });

    item.append(btn, more);
    return item;
}

function buildItemMenu(o, id) {
    const menu = el('div', 'sbhm-item-menu');
    const add = (label, fn) => {
        const b = el('button', 'sbhm-menu-btn', label);
        b.type = 'button';
        b.addEventListener('click', (e) => { e.stopPropagation(); menu.remove(); fn(); });
        menu.appendChild(b);
    };
    add('✏️ Editar persona…', () => openPersonaEditor(id));
    const curFolders = foldersOf(o, id);
    if (o.folderOrder.length) {
        menu.appendChild(el('div', 'sbhm-menu-label', 'Pastas'));
        for (const f of o.folderOrder) {
            if (curFolders.includes(f)) add('✕ Sair de "' + f + '"', () => { unassignFolder(o, id, f); renderSheetContent(); });
            else add('→ Mover para "' + f + '"', () => { assignFolder(o, id, f); renderSheetContent(); });
        }
    }
    add('+ Nova pasta…', () => inlinePrompt('Nome da nova pasta:', (n) => { addFolder(o, n); assignFolder(o, id, n); renderSheetContent(); }));
    const curTags = o.tagMap[id] || [];
    if (o.tags.length) {
        menu.appendChild(el('div', 'sbhm-menu-label', 'Tags'));
        for (const t of o.tags) {
            if (curTags.includes(t.id)) add('✕ Remover tag "' + t.name + '"', () => { unassignTag(o, id, t.id); renderSheetContent(); });
            else add('🏷 ' + t.name, () => { assignTag(o, id, t.id); renderSheetContent(); });
        }
    }
    add('+ Nova tag…', () => inlinePrompt('Nome da nova tag:', (n) => { const t = addTag(o, n); if (t) assignTag(o, id, t.id); renderSheetContent(); }));
    return menu;
}

function renderSheetContent() {
    if (!sheetPanel) return;
    const o = org();
    const personas = power_user?.personas || {};
    const sigSheet = freshSignal();
    sheetPanel.replaceChildren();

    const head = el('div', 'sbhm-sheet-head');
    if (sheetState.folder) {
        const back = el('button', 'sbhm-sheet-back', '‹');
        back.type = 'button';
        back.title = 'Voltar';
        back.setAttribute('aria-label', 'Voltar');
        back.addEventListener('click', () => { sheetState.folder = null; renderSheetContent(); });
        head.appendChild(back);
    }
    head.appendChild(el('div', 'sbhm-sheet-title', sheetState.folder ? sheetState.folder : 'Suas personas'));
    const actions = el('div', 'sbhm-sheet-actions');
    const nf = el('button', 'sbhm-mini-btn', '+ Pasta'); nf.type = 'button';
    nf.addEventListener('click', () => inlinePrompt('Nome da nova pasta:', (n) => { addFolder(o, n); renderSheetContent(); }));
    const nt = el('button', 'sbhm-mini-btn', '+ Tag'); nt.type = 'button';
    nt.addEventListener('click', () => inlinePrompt('Nome da nova tag:', (n) => { addTag(o, n); renderSheetContent(); }));
    actions.append(nf, nt);
    head.appendChild(actions);
    sheetPanel.appendChild(head);

    const search = el('input', 'sbhm-sheet-search');
    search.type = 'search';
    search.placeholder = 'Buscar persona…';
    search.setAttribute('aria-label', 'Buscar persona');
    search.value = sheetState.query;
    search.addEventListener('input', () => { sheetState.query = search.value.trim().toLowerCase(); renderList(); });
    sheetPanel.appendChild(search);

    if (o.tags.length) {
        const bar = el('div', 'sbhm-tag-bar');
        for (const t of o.tags) {
            const on = sheetState.activeTags.has(t.id);
            const chip = el('button', 'sbhm-tag-chip' + (on ? ' on' : ''), t.name);
            chip.type = 'button';
            if (on) { chip.style.background = t.color; chip.style.color = contrastOn(t.color); }
            chip.style.borderColor = t.color;
            chip.addEventListener('click', () => {
                if (sheetState.activeTags.has(t.id)) sheetState.activeTags.delete(t.id); else sheetState.activeTags.add(t.id);
                renderSheetContent();
            });
            bar.appendChild(chip);
        }
        sheetPanel.appendChild(bar);
    }

    if (!sheetState.folder && o.folderOrder.length) {
        const sec = el('div', 'sbhm-folders');
        for (const fname of o.folderOrder) {
            const memberIds = Object.keys(o.map).filter(id => (o.map[id] || []).includes(fname) && personas[id]);
            const count = memberIds.length;
            const row = el('button', 'sbhm-folder-row');
            row.type = 'button';
            const mid = el('span', 'sbhm-folder-mid');
            mid.appendChild(el('span', 'sbhm-folder-name', fname));
            if (o.folders[fname]?.desc) mid.appendChild(el('small', 'sbhm-folder-desc', o.folders[fname].desc));
            // prévia das fotos das personas dentro da pasta (até 4)
            const prev = el('span', 'sbhm-folder-preview');
            for (const pid of memberIds.slice(0, 4)) {
                const pimg = document.createElement('img');
                pimg.src = personaAvatarUrl(pid);
                pimg.alt = '';
                pimg.loading = 'lazy';
                pimg.addEventListener('error', () => { pimg.remove(); }, { once: true });
                prev.appendChild(pimg);
            }
            row.append(el('span', 'sbhm-folder-left', '📁'), mid, prev, el('span', 'sbhm-folder-count', String(count)));
            row.addEventListener('click', () => { sheetState.folder = fname; renderSheetContent(); });
            sec.appendChild(row);
        }
        sheetPanel.appendChild(sec);
    }

    listBox = el('div', 'sbhm-sheet-list');
    sheetPanel.appendChild(listBox);
    renderList();
}

function buildPersonaSheet() {
    const sheet = document.createElement('div');
    sheet.className = 'sbhm-sheet-backdrop';
    sheet.hidden = true;
    const panel = document.createElement('div');
    panel.className = 'sbhm-sheet';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Escolher persona');
    sheet.appendChild(panel);
    sheet.addEventListener('click', (e) => { if (e.target === sheet) closePersonaSheet(); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && personaSheet && !personaSheet.hidden) closePersonaSheet(); });
    document.addEventListener('click', (e) => {
        if (!e.target.closest('.sbhm-item-menu') && !e.target.closest('.sbhm-more')) {
            document.querySelectorAll('.sbhm-item-menu').forEach(m => m.remove());
        }
    });
    sheetPanel = panel;
    return sheet;
}

function openPersonaSheet() {
    org(); // garante migração única do PersonaTools
    if (!personaSheet || !personaSheet.isConnected) {
        personaSheet = buildPersonaSheet();
        document.body.appendChild(personaSheet);
    }
    renderSheetContent();
    personaSheet.hidden = false;
    document.body.classList.add('sbhm-sheet-open');
}
function closePersonaSheet() {
    if (personaSheet) personaSheet.hidden = true;
    document.body.classList.remove('sbhm-sheet-open');
}

// ---------- persona editor (editar nome/título/descrição/lorebook) ----------
let editorBackdrop = null;
async function openPersonaEditor(avatarId) {
    const personas = power_user?.personas || {};
    const desc = power_user?.persona_descriptions?.[avatarId] || {};
    const curName = personas[avatarId] || '';

    // lorebooks disponíveis
    let worldNames = [];
    try {
        const mod = await import('../../../world-info.js');
        worldNames = mod.world_names || [];
    } catch { /* fallback: busca via API */ }
    if (!worldNames.length) {
        try {
            const r = await fetch('/api/worlds/getAll', { headers: getRequestHeaders() });
            if (r.ok) { const d = await r.json(); worldNames = (d.worlds || []).map(w => w.name); }
        } catch { /* ignore */ }
    }

    const backdrop = el('div', 'sbhm-sheet-backdrop sbhm-editor-backdrop');
    const panel = el('div', 'sbhm-sheet sbhm-editor');
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Editar persona');

    const head = el('div', 'sbhm-sheet-head');
    head.appendChild(el('div', 'sbhm-sheet-title', 'Editar persona'));
    const closeB = el('button', 'sbhm-mini-btn ghost', '✕'); closeB.type = 'button';
    closeB.addEventListener('click', () => backdrop.remove());
    head.appendChild(closeB);
    panel.appendChild(head);

    const nameIn = el('input', 'sbhm-editor-input');
    nameIn.type = 'text'; nameIn.value = curName; nameIn.placeholder = 'Nome da persona';
    nameIn.setAttribute('aria-label', 'Nome da persona');

    const titleIn = el('input', 'sbhm-editor-input');
    titleIn.type = 'text'; titleIn.value = desc.title || ''; titleIn.placeholder = 'Título (opcional)';
    titleIn.setAttribute('aria-label', 'Título');

    const descIn = el('textarea', 'sbhm-editor-textarea');
    descIn.value = desc.description || ''; descIn.placeholder = 'Descrição da persona';
    descIn.setAttribute('aria-label', 'Descrição da persona');
    descIn.rows = 6;

    const loreLabel = el('label', 'sbhm-editor-label', 'Lorebook vinculado');
    const loreSel = el('select', 'sbhm-editor-input');
    loreSel.appendChild(new Option('(nenhum)', ''));
    for (const w of worldNames) loreSel.appendChild(new Option(w, w));
    loreSel.value = desc.lorebook || '';

    const saveB = el('button', 'sbhm-mini-btn sbhm-editor-save', 'Salvar'); saveB.type = 'button';
    saveB.addEventListener('click', async () => {
        const newName = nameIn.value.trim();
        if (newName && newName !== curName) {
            power_user.personas[avatarId] = newName;
        }
        const d = power_user.persona_descriptions[avatarId] ??= {};
        d.title = titleIn.value.trim();
        d.description = descIn.value;
        d.lorebook = loreSel.value || '';
        saveSettingsDebounced();
        eventSource.emit(event_types.PERSONA_UPDATED, avatarId);
        if (avatarId === user_avatar) updatePersonaBtn();
        backdrop.remove();
        renderSheetContent();
    });

    panel.append(nameIn, titleIn, descIn, loreLabel, loreSel, saveB);
    backdrop.appendChild(panel);
    backdrop.addEventListener('click', (e) => { if (e.target === backdrop) backdrop.remove(); });
    document.body.appendChild(backdrop);
    editorBackdrop = backdrop;
    nameIn.focus();
}

// ---------- v4: modo leve global (item 2) ----------
let perfStyleEl = null;
function applyPerfMode() {
    const on = settings().perfMode;
    document.documentElement.classList.toggle('sbhm-perf-mode', on);
    if (on && !perfStyleEl) {
        perfStyleEl = document.createElement('style');
        perfStyleEl.id = 'sbhm-perf-style';
        perfStyleEl.textContent = `
            .sbhm-perf-mode *, .sbhm-perf-mode *::before, .sbhm-perf-mode *::after {
                backdrop-filter: none !important;
                -webkit-backdrop-filter: none !important;
                animation-duration: 0.01ms !important;
                animation-iteration-count: 1 !important;
                transition-duration: 0.01ms !important;
                scroll-behavior: auto !important;
            }
            .sbhm-perf-mode * { box-shadow: none !important; text-shadow: none !important; }
            .sbhm-perf-mode .mes .mes_text img, .sbhm-perf-mode .mes_avatar img { filter: none !important; }
        `;
        document.head.appendChild(perfStyleEl);
    }
}

// ---------- v4: HUD de performance (item 3) ----------
let hudEl = null, hudTimer = null, hudFpsFrames = 0, hudFpsLast = 0, hudFps = 0;
function hudRaf(t) {
    hudFpsFrames++;
    if (!hudFpsLast) hudFpsLast = t;
    if (t - hudFpsLast >= 1000) {
        hudFps = Math.round(hudFpsFrames * 1000 / (t - hudFpsLast));
        hudFpsFrames = 0; hudFpsLast = t;
        updateHud();
    }
    if (hudEl && hudEl.isConnected) requestAnimationFrame(hudRaf);
}
function updateHud() {
    if (!hudEl) return;
    const mem = performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null;
    const domNodes = document.getElementById('chat') ? document.getElementById('chat').querySelectorAll('*').length : 0;
    const msgs = document.querySelectorAll('#chat .mes').length;
    hudEl.innerHTML = `<b>SBHM</b> FPS:${hudFps} ` + (mem ? `heap:${mem}MB ` : '') + `DOM:${domNodes} msgs:${msgs}`;
}
function startHud() {
    stopHud();
    if (!settings().hud) return;
    hudEl = document.createElement('div');
    hudEl.id = 'sbhm-hud';
    hudEl.addEventListener('click', () => { hudEl.classList.toggle('sbhm-hud-min'); });
    document.body.appendChild(hudEl);
    requestAnimationFrame(hudRaf);
}
function stopHud() {
    if (hudEl) { hudEl.remove(); hudEl = null; }
}

// ---------- v4: botão prune DOM no chat (item 4) ----------
async function pruneChatDom() {
    try {
        const mod = await import('../../../scripts/chat-render-lifecycle/render-window.js');
        // tenta chamar o prune interno se existir
        if (typeof mod.pruneChatDom === 'function') { mod.pruneChatDom(); return; }
    } catch { /* fallback abaixo */ }
    // fallback: remover mensagens antigas do DOM manualmente (mantém últimas 15)
    const chat = document.getElementById('chat');
    if (!chat) return;
    const mes = [...chat.querySelectorAll('.mes')];
    const keep = settings().perfMode ? 15 : 30;
    for (const m of mes.slice(0, Math.max(0, mes.length - keep))) {
        if (!m.classList.contains('system')) m.remove();
    }
    console.log('[sbhm] prune DOM: removeu', Math.max(0, mes.length - keep), 'msgs antigas');
}

// ---------- home shell ----------
function buildHome() {
    root = document.createElement('section');
    root.id = 'sbhm-home';
    root.setAttribute('aria-label', 'Home — seus chats');

    const header = document.createElement('header');
    header.className = 'sbhm-header';
    const title = document.createElement('h1');
    title.textContent = 'Chats';
    personaBtn = document.createElement('button');
    personaBtn.type = 'button';
    personaBtn.className = 'sbhm-persona-btn';
    personaBtn.title = 'Trocar persona';
    const pimg = document.createElement('img');
    pimg.alt = '';
    const pname = document.createElement('span');
    pname.className = 'sbhm-persona-name';
    personaBtn.append(pimg, pname);
    personaBtn.addEventListener('click', openPersonaSheet);
    header.append(title, personaBtn);

    const toolbar = document.createElement('div');
    toolbar.className = 'sbhm-toolbar';
    searchInput = document.createElement('input');
    searchInput.type = 'search';
    searchInput.className = 'sbhm-search';
    searchInput.placeholder = 'Buscar chat…';
    searchInput.setAttribute('aria-label', 'Buscar chat');
    searchInput.addEventListener('input', () => { query = searchInput.value.trim().toLowerCase(); sortAndRender(true); });

    filterBar = document.createElement('div');
    filterBar.className = 'sbhm-filters';
    filterBar.setAttribute('role', 'tablist');
    for (const [key, label] of [['all', 'Todos'], ['individual', 'Individuais'], ['group', 'Grupos']]) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'sbhm-filter' + (key === filter ? ' sbhm-active' : '');
        b.textContent = label;
        b.setAttribute('role', 'tab');
        b.addEventListener('click', () => {
            filter = key;
            filterBar.querySelectorAll('.sbhm-filter').forEach(x => x.classList.toggle('sbhm-active', x === b));
            sortAndRender(true);
        });
        filterBar.appendChild(b);
    }
    toolbar.append(searchInput, filterBar);

    listEl = document.createElement('div');
    listEl.className = 'sbhm-list';

    const empty = document.createElement('div');
    empty.className = 'sbhm-empty';
    empty.textContent = 'Nenhum chat ainda.';
    empty.style.display = 'none';

    sentinel = document.createElement('div');
    sentinel.className = 'sbhm-sentinel';
    sentinel.innerHTML = '<span class="sbhm-spinner"></span>';
    sentinel.style.display = 'none';

    root.append(header, toolbar, listEl, empty, sentinel);
    return root;
}

function ensureInjected() {
    if (!root) {
        root = buildHome();
        const chat = document.getElementById('chat');
        chat?.appendChild(root);
        observer = new IntersectionObserver((entries) => {
            for (const en of entries) if (en.isIntersecting) loadMore();
        }, { root, rootMargin: '300px', threshold: 0 });
        observer.observe(sentinel);
        updatePersonaBtn();
    }
}

function applyVisibility() {
    // show our home only when no chat is open (same condition the native landing page uses)
    const chatOpen = !!document.querySelector('#chat .mes') || !!ctx?.getCurrentChatId?.();
    const show = !chatOpen;
    document.body.classList.toggle('sbhm-active', show);
    if (show) {
        ensureInjected();
        if (root && !root.isConnected) document.getElementById('chat')?.appendChild(root);
        if (renderedCount === 0 && allChats.length === 0) refresh();
    }
}

function isVisible(el) {
    if (!el) return false;
    // offsetParent é mais barato que getBoundingClientRect (sem reflow forçado)
    return el.offsetParent !== null || el === document.body;
}

// ---------- lifecycle ----------
// ---------- v4 item 1: painel de configuração nas extensões ----------
function renderExtensionSettingsPanel() {
    const host = document.getElementById('extensions_settings2') ?? document.getElementById('extensions_settings');
    if (!host) return;
    if (host.querySelector('#sbhm-settings-drawer')) return;
    const s = settings();

    const drawer = document.createElement('div');
    drawer.id = 'sbhm-settings-drawer';
    drawer.classList.add('inline-drawer');
    drawer.dataset.extensionName = 'SB Home Mobile';

    const toggle = document.createElement('div');
    toggle.classList.add('inline-drawer-toggle', 'inline-drawer-header');
    const b = document.createElement('b'); b.textContent = 'SB Home Mobile (v4)';
    const icon = document.createElement('div');
    icon.classList.add('inline-drawer-icon', 'fa-solid', 'fa-circle-chevron-down', 'down');
    toggle.append(b, icon);
    toggle.addEventListener('click', () => {
        drawer.classList.toggle('open');
        icon.classList.toggle('down');
    });

    const content = document.createElement('div');
    content.classList.add('inline-drawer-content');

    const mkToggle = (label, key, desc, onChange) => {
        const lab = document.createElement('label');
        lab.classList.add('checkbox_label');
        const row = document.createElement('span');
        row.style.display = 'flex'; row.style.alignItems = 'center'; row.style.gap = '8px';
        const inp = document.createElement('input');
        inp.type = 'checkbox'; inp.checked = !!s[key];
        inp.addEventListener('change', () => {
            s[key] = inp.checked;
            saveSettingsDebounced();
            if (onChange) onChange(inp.checked);
        });
        const txt = document.createElement('span'); txt.textContent = label;
        row.append(inp, txt);
        lab.appendChild(row);
        if (desc) { const d = document.createElement('small'); d.textContent = desc; d.style.opacity = '.6'; lab.appendChild(d); }
        content.appendChild(lab);
    };

    mkToggle('Modo leve global', 'perfMode', 'Desliga blur/sombras/animações em todo o app (mais rápido no celular)', (on) => applyPerfMode());
    mkToggle('HUD de performance', 'hud', 'Mostra FPS, heap JS e nº de nós DOM (toque para minimizar)', (on) => on ? startHud() : stopHud());
    mkToggle('Botão "Prune DOM" no chat', 'pruneBtn', 'Remove mensagens antigas do DOM do chat aberto', null);
    mkToggle('Pastas/tags de personas em arquivo externo', 'externalOrg', 'Salva personaOrg em user/files/sbhm-persona-org.json (tira do settings.json). Ao ligar, migra os dados atuais agora', (on) => {
        orgExternalLoaded = false; orgExternal = null;
        if (on) ensureOrgExternal();
    });

    const pruneNow = document.createElement('div');
    pruneNow.classList.add('menu_button'); pruneNow.style.marginTop = '8px';
    pruneNow.textContent = '🧹 Prune DOM do chat atual agora';
    pruneNow.addEventListener('click', () => pruneChatDom());
    content.appendChild(pruneNow);

    drawer.append(toggle, content);
    host.appendChild(drawer);
}

// injeta botão prune no topo do chat quando abre um chat e pruneBtn ligado
function ensurePruneBtn() {
    if (!settings().pruneBtn) return;
    const host = document.getElementById('top-bar') || document.getElementById('send_form')?.parentElement;
    if (!host || document.getElementById('sbhm-prune-btn')) return;
    const btn = document.createElement('button');
    btn.id = 'sbhm-prune-btn';
    btn.type = 'button';
    btn.className = 'menu_button sbhm-prune-btn';
    btn.textContent = '🧹';
    btn.title = 'Prune DOM (remover msgs antigas)';
    btn.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); pruneChatDom(); });
    host.appendChild(btn);
}

export function sbhmActivate() {
    ctx = getContext();
    console.log('[sbhm] activated');

    eventSource.on(event_types.APP_READY, () => { applyVisibility(); refresh(); });
    eventSource.on(event_types.CHAT_CHANGED, () => { applyVisibility(); });
    eventSource.on(event_types.CHAT_CREATED, () => { if (document.body.classList.contains('sbhm-active')) refresh(); });
    eventSource.on(event_types.CHAT_DELETED, () => { if (document.body.classList.contains('sbhm-active')) refresh(); });
    eventSource.on(event_types.GROUP_CHAT_CREATED, () => { if (document.body.classList.contains('sbhm-active')) refresh(); });
    eventSource.on(event_types.GROUP_CHAT_DELETED, () => { if (document.body.classList.contains('sbhm-active')) refresh(); });
    eventSource.on(event_types.MESSAGE_SENT, debounceRefresh);
    eventSource.on(event_types.MESSAGE_RECEIVED, debounceRefresh);
    eventSource.on(event_types.PERSONA_CHANGED, () => { updatePersonaBtn(); });
    eventSource.on(event_types.CHAT_CHANGED, () => { ensurePruneBtn(); });
    eventSource.on(event_types.CHARACTER_MESSAGE_RENDERED, () => { ensurePruneBtn(); });
    ensureOrgExternal();
    applyPerfMode();
    startHud();
    renderExtensionSettingsPanel();

    // watch #chat for welcome panel appearing/disappearing
    const chatEl = document.getElementById('chat');
    if (chatEl) {
        new MutationObserver(() => applyVisibility()).observe(chatEl, { childList: true, subtree: false });
    }
    applyVisibility();
}

let refreshTimer = null;
function debounceRefresh() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => { if (document.body.classList.contains('sbhm-active')) refresh(); }, 800);
}
