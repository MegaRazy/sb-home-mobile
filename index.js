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
let allChats = [];          // full sorted list from server
let renderedCount = 0;
let loading = false;
let filter = 'all';         // all | individual | group
let query = '';
let pinnedSet = new Set();

function settings() {
    extension_settings[EXT_NAME] ??= { enabled: true, pageSize: PAGE_SIZE };
    return extension_settings[EXT_NAME];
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

function makeChatEl(chat) {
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
    pin.addEventListener('click', (e) => togglePin(chat, e));

    el.append(img, body, pin);
    el.addEventListener('click', () => openChat(chat));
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

// ---------- persona ----------
function currentPersonaName() {
    const id = user_avatar;
    return power_user?.personas?.[id] || id || 'Persona';
}

function updatePersonaBtn() {
    if (!personaBtn) return;
    const id = user_avatar;
    const img = personaBtn.querySelector('img');
    if (img) img.src = id ? getThumbnailUrl('avatar', id) : system_avatar;
    personaBtn.querySelector('.sbhm-persona-name').textContent = currentPersonaName();
}

function buildPersonaSheet() {
    const sheet = document.createElement('div');
    sheet.className = 'sbhm-sheet-backdrop';
    sheet.hidden = true;
    const panel = document.createElement('div');
    panel.className = 'sbhm-sheet';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Escolher persona');
    const title = document.createElement('div');
    title.className = 'sbhm-sheet-title';
    title.textContent = 'Sua persona';
    const list = document.createElement('div');
    list.className = 'sbhm-sheet-list';
    const personas = power_user?.personas || {};
    const ids = Object.keys(personas);
    if (!ids.length) {
        const d = document.createElement('div');
        d.className = 'sbhm-sheet-empty';
        d.textContent = 'Nenhuma persona criada.';
        list.appendChild(d);
    }
    for (const id of ids) {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'sbhm-sheet-item' + (id === user_avatar ? ' sbhm-active' : '');
        const img = document.createElement('img');
        img.src = getThumbnailUrl('avatar', id);
        img.alt = '';
        const name = document.createElement('span');
        name.textContent = personas[id];
        const desc = power_user?.persona_descriptions?.[id]?.title || power_user?.persona_descriptions?.[id]?.description || '';
        const sub = document.createElement('small');
        sub.textContent = String(desc).slice(0, 60);
        const txt = document.createElement('div');
        txt.append(name, sub);
        item.append(img, txt);
        item.addEventListener('click', async () => {
            try { await setUserAvatar(id); } catch (e) { console.error('[sbhm] persona', e); }
            closePersonaSheet();
        });
        list.appendChild(item);
    }
    panel.append(title, list);
    sheet.appendChild(panel);
    sheet.addEventListener('click', (e) => { if (e.target === sheet) closePersonaSheet(); });
    return sheet;
}

function openPersonaSheet() {
    if (!personaSheet) { personaSheet = buildPersonaSheet(); document.body.appendChild(personaSheet); }
    else { personaSheet.replaceChildren(); const p = buildPersonaSheet(); personaSheet.replaceWith(p); personaSheet = p; }
    personaSheet.hidden = false;
    document.body.classList.add('sbhm-sheet-open');
}
function closePersonaSheet() {
    if (personaSheet) personaSheet.hidden = true;
    document.body.classList.remove('sbhm-sheet-open');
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
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0;
}

// ---------- lifecycle ----------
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
