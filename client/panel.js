// SPDX-License-Identifier: AGPL-3.0-only
// Mythic Oracle — Tabbed GM Console (chat.window) powered by ctx.chats.follow.
import { ODDS_LIST } from './constants.js';
import { renderRollLine, renderEventCard } from './dialogs.js';

const TABS = [
    { id: 'oracle',  label: 'Oracle',  icon: 'fa-dice-d20' },
    { id: 'npcs',    label: 'NPCs',    icon: 'fa-users' },
    { id: 'threads', label: 'Threads', icon: 'fa-code-branch' },
    { id: 'log',     label: 'Log',     icon: 'fa-scroll' },
    { id: 'presets', label: 'Presets', icon: 'fa-swatchbook' },
];

export function mountOraclePanel(bodyEl, ctx, { dialogs, onStateChanged = () => {} } = {}) {
    const { CoreAPI } = ctx;
    const esc = (v) => CoreAPI.escapeHtml(String(v ?? ''));
    const call = ctx.server.call;

    bodyEl.innerHTML = `
        <div class="mo">
            <div class="mo-top" data-mo-top></div>
            <div class="mo-tabs" data-mo-tabs role="tablist" aria-label="Mythic Oracle"></div>
            <div class="mo-pane" data-mo-pane></div>
            <div class="cl-cwin-empty cl-hidden" data-mo-empty>
                <i class="fa-solid fa-dice-d20" aria-hidden="true"></i>
                <p>Open a conversation to run Mythic Oracle.</p>
            </div>
        </div>`;

    const $ = (s) => bodyEl.querySelector(s);
    const topEl = $('[data-mo-top]');
    const tabsEl = $('[data-mo-tabs]');
    const paneEl = $('[data-mo-pane]');
    const emptyEl = $('[data-mo-empty]');

    let chatId = null;
    let data = null;
    let activeTab = 'oracle';
    // Clicks made while a write is in flight queue behind it instead of being dropped
    let chain = Promise.resolve();
    let inFlight = 0;
    function serial(fn) {
        inFlight++;
        const run = chain.then(fn);
        chain = run.catch(() => {}).finally(() => { inFlight--; paint(); });
        return run;
    }

    const follow = ctx.chats.follow({
        read: (id) => call(`/chats/${encodeURIComponent(id)}`),
        moved: (id) => {
            chatId = id;
            data = null;
            paint();
        },
        apply: (next) => {
            data = next;
            if (next?.state && chatId) onStateChanged(chatId, next);
            paint();
        },
        fail: (e) => {
            data = { error: e.message };
            paint();
        },
        working: (next) => !!next?.working,
        soonMs: 350,
        pollMs: 1800,
    });

    // Each write is sent to the chat it was made for, even if the window follows another chat by the time it runs
    function patchState(patch) {
        const target = chatId;
        if (!target) return Promise.resolve();
        return serial(async () => {
            try {
                const res = await call(`/chats/${encodeURIComponent(target)}`, 'PATCH', patch);
                if (target !== chatId) return;
                if (data) data.state = res.state;
                onStateChanged(target, data);
            } catch (e) {
                CoreAPI.showToast(`Mythic Oracle: ${e.message}`, 'error');
            }
        });
    }

    function runPost(subpath, body = {}, toastFn = null) {
        const target = chatId;
        if (!target) return Promise.resolve(null);
        paint();
        return serial(async () => {
            try {
                const res = await call(`/chats/${encodeURIComponent(target)}${subpath}`, 'POST', body);
                if (toastFn) toastFn(res);
                if (target === chatId) await follow.reload();
                return res;
            } catch (e) {
                CoreAPI.showToast(`Mythic Oracle: ${e.message}`, 'error');
                return null;
            }
        });
    }

    function paint() {
        if (!chatId) {
            topEl.classList.add('cl-hidden');
            tabsEl.classList.add('cl-hidden');
            paneEl.classList.add('cl-hidden');
            emptyEl.classList.remove('cl-hidden');
            return;
        }
        emptyEl.classList.add('cl-hidden');
        topEl.classList.remove('cl-hidden');
        tabsEl.classList.remove('cl-hidden');
        paneEl.classList.remove('cl-hidden');

        if (!data) {
            topEl.innerHTML = '<span class="mo-dim">Loading Mythic Oracle...</span>';
            paneEl.innerHTML = '';
            return;
        }
        if (data.error) {
            topEl.innerHTML = `<span class="mo-dim">Error: ${esc(data.error)}</span>`;
            paneEl.innerHTML = '';
            return;
        }

        const s = data.state;
        const workingBadge = data.working || inFlight > 0
            ? '<span class="mo-pill is-busy"><i class="fa-solid fa-spinner fa-spin" aria-hidden="true"></i> Working</span>'
            : '';
        topEl.innerHTML = `
            <label class="mo-toggle">
                <input type="checkbox" class="cl-switch-input" data-mo-enabled ${s.enabled ? 'checked' : ''}>
                <span class="cl-switch" aria-hidden="true"></span>
                <span>Oracle ${s.enabled ? 'Active' : 'Paused'}</span>
            </label>
            <div class="mo-top-meta">
                <span class="mo-pill">Scene #${esc(s.sceneNumber)}</span>
                <span class="mo-pill">Chaos ${esc(s.chaos)}/9</span>
                ${workingBadge}
            </div>`;

        topEl.querySelector('[data-mo-enabled]').addEventListener('change', (e) => {
            void patchState({ enabled: e.target.checked });
        });

        tabsEl.innerHTML = TABS.map(t => {
            let count = '';
            if (t.id === 'npcs') count = ` (${(s.characters || []).filter(c => c.active !== false).length})`;
            if (t.id === 'threads') count = ` (${(s.threads || []).filter(x => x.status !== 'resolved').length})`;
            return `<button type="button" class="mo-tab ${activeTab === t.id ? 'is-on' : ''}" data-mo-tab="${t.id}" role="tab" aria-selected="${activeTab === t.id}">
                <i class="fa-solid ${t.icon}" aria-hidden="true"></i> ${esc(t.label)}${count}
            </button>`;
        }).join('');
        for (const btn of tabsEl.querySelectorAll('[data-mo-tab]')) {
            btn.addEventListener('click', () => { activeTab = btn.dataset.moTab; paint(); });
        }

        if (activeTab === 'oracle') paintOracleTab(s);
        else if (activeTab === 'npcs') paintNpcsTab(s);
        else if (activeTab === 'threads') paintThreadsTab(s);
        else if (activeTab === 'log') paintLogTab();
        else if (activeTab === 'presets') paintPresetsTab(s);
    }

    function paintOracleTab(s) {
        const pending = s.pending;
        const pendingHtml = pending && (pending.rolls?.length || pending.events?.length || pending.sceneCheck) ? `
            <div class="mo-card mo-pending">
                <div class="mo-card-head">
                    <span><i class="fa-solid fa-bolt" aria-hidden="true"></i> Queued for Next Reply</span>
                    <button type="button" class="cl-cwin-btn-text" data-mo-clear-pending>Clear</button>
                </div>
                ${pending.sceneCheck ? `<div class="mo-pill is-event">Scene Check: ${esc(pending.sceneCheck.kind.toUpperCase())} (d10=${esc(pending.sceneCheck.roll)})</div>` : ''}
                ${(pending.rolls || []).map(r => renderRollLine(r, esc)).join('')}
                ${(pending.events || []).map(ev => renderEventCard(ev, esc)).join('')}
            </div>` : '';

        const pips = Array.from({ length: 9 }, (_, i) => {
            const n = i + 1;
            const cls = `mo-chaos-pip${s.chaos === n ? ' is-active' : ''}${n >= 7 ? ' is-high' : ''}`;
            return `<button type="button" class="${cls}" data-mo-chaos="${n}" title="Set Chaos Factor to ${n}">${n}</button>`;
        }).join('');

        paneEl.innerHTML = `
            ${pendingHtml}
            <div class="mo-card">
                <div class="mo-card-head">
                    <span>Chaos Factor (${esc(s.chaos)}/9)</span>
                    <span class="mo-dim">${data.settings?.eventTrigger === 'chaos_die' ? '1d10 Chaos Die' : 'Mythic 2e Doubles'}</span>
                </div>
                <div class="mo-chaos-bar">${pips}</div>
            </div>

            <div class="mo-card">
                <div class="mo-card-head"><span>Ask the Fate Chart</span></div>
                <div class="mo-inline-form">
                    <input type="text" class="glass-input" data-mo-fate-q placeholder="Yes/No question about world or NPC...">
                </div>
                <div class="mo-inline-form">
                    <select class="cl-select-fluid" data-mo-fate-odds>
                        ${ODDS_LIST.map(o => `<option value="${esc(o)}"${o === '50/50' ? ' selected' : ''}>${esc(o)}</option>`).join('')}
                    </select>
                    <button type="button" class="cl-cwin-btn-text is-primary" data-mo-fate-go>
                        <i class="fa-solid fa-dice-d20" aria-hidden="true"></i> Roll
                    </button>
                </div>
            </div>

            <div class="mo-card">
                <div class="mo-card-head"><span>GM Tools</span></div>
                <div class="mo-actions-grid">
                    <button type="button" class="cl-cwin-btn-text" data-mo-act="scene-check"><i class="fa-solid fa-clapperboard" aria-hidden="true"></i> New Scene Check</button>
                    <button type="button" class="cl-cwin-btn-text" data-mo-act="event"><i class="fa-solid fa-bolt" aria-hidden="true"></i> Random Event</button>
                    <button type="button" class="cl-cwin-btn-text" data-mo-act="meaning"><i class="fa-solid fa-shuffle" aria-hidden="true"></i> Roll Meaning</button>
                    <button type="button" class="cl-cwin-btn-text" data-mo-act="director"><i class="fa-solid fa-list-check" aria-hidden="true"></i> Update Scene</button>
                </div>
                <button type="button" class="cl-cwin-btn-text" data-mo-act="init-scene"><i class="fa-solid fa-flag-checkered" aria-hidden="true"></i> Initialize Scene from Chat History</button>
            </div>

            <div class="mo-card">
                <div class="mo-card-head"><span>Scene #${esc(s.sceneNumber)} Summary</span></div>
                <textarea class="glass-input" rows="3" data-mo-summary placeholder="Where the current scene stands...">${esc(s.sceneSummary || '')}</textarea>
            </div>`;

        const oddsSel = paneEl.querySelector('[data-mo-fate-odds]');
        CoreAPI.initCustomSelect?.(oddsSel);

        paneEl.querySelector('[data-mo-clear-pending]')?.addEventListener('click', () => {
            const target = chatId;
            void serial(async () => {
                try {
                    await call(`/chats/${encodeURIComponent(target)}/pending`, 'DELETE');
                    if (target === chatId) await follow.reload();
                } catch (e) { CoreAPI.showToast(`Mythic Oracle: ${e.message}`, 'error'); }
            });
        });
        for (const pip of paneEl.querySelectorAll('[data-mo-chaos]')) {
            pip.addEventListener('click', () => void patchState({ chaos: Number(pip.dataset.moChaos) }));
        }
        const doFate = () => {
            const q = paneEl.querySelector('[data-mo-fate-q]').value.trim();
            if (!q) return;
            void runPost('/fate', { question: q, odds: oddsSel.value, attachToNext: true }, (r) => {
                CoreAPI.showToast(`Fate: ${r.roll.outcome} (d100=${r.roll.roll}/${r.roll.chance}%)${r.event ? ` + ${r.event.focus}` : ''}`, 'info', 4500);
            });
        };
        paneEl.querySelector('[data-mo-fate-go]').addEventListener('click', doFate);
        paneEl.querySelector('[data-mo-fate-q]').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); doFate(); } });

        paneEl.querySelector('[data-mo-act="scene-check"]').addEventListener('click', () => {
            void runPost('/scene-check', { attachToNext: true }, (r) => {
                CoreAPI.showToast(`Scene #${r.state.sceneNumber}: ${r.check.kind.toUpperCase()} (d10=${r.check.roll} vs Chaos ${r.check.chaos})`, r.check.kind === 'expected' ? 'info' : 'warning', 5000);
            });
        });
        paneEl.querySelector('[data-mo-act="event"]').addEventListener('click', () => {
            void runPost('/event', { attachToNext: true }, (r) => {
                CoreAPI.showToast(`Random Event: ${r.event.focus} (${r.event.action} + ${r.event.subject})`, 'info', 5000);
            });
        });
        paneEl.querySelector('[data-mo-act="meaning"]').addEventListener('click', () => {
            void runPost('/meaning', {}, (r) => {
                CoreAPI.showToast(`Meaning: ${r.meaning.action} + ${r.meaning.subject} (${r.meaning.descriptor})`, 'info', 5000);
            });
        });
        paneEl.querySelector('[data-mo-act="director"]').addEventListener('click', () => {
            void runPost('/director', {}, () => CoreAPI.showToast('Scene Director queued...', 'info', 2500));
        });
        paneEl.querySelector('[data-mo-act="init-scene"]').addEventListener('click', () => {
            void runPost('/init-scene', {}, (r) => CoreAPI.showToast(`Initialized Scene #${r.state.sceneNumber} (Chaos ${r.state.chaos})`, 'success', 3500));
        });
        paneEl.querySelector('[data-mo-summary]').addEventListener('change', (e) => {
            void patchState({ sceneSummary: e.target.value });
        });
    }

    function paintNpcsTab(s) {
        const chars = s.characters || [];
        paneEl.innerHTML = `
            <div class="mo-inline-form">
                <input type="text" class="glass-input" data-mo-npc-name placeholder="NPC name (blank = auto UNE)...">
                <button type="button" class="cl-cwin-btn-text is-primary" data-mo-roll-une>
                    <i class="fa-solid fa-user-plus" aria-hidden="true"></i> Roll UNE
                </button>
            </div>
            ${chars.length ? chars.map((c, idx) => {
                const u = c.une || {};
                const written = c.profileSource === 'written';
                const sourceTag = u.modifier ? (written
                    ? '<span class="mo-pill is-yes" title="Written by the model from the story and the character\'s source">From story</span>'
                    : '<span class="mo-pill is-event" title="UNE dice: the narrator reads these in context and drops any that clash">Rolled</span>') : '';
                return `<div class="mo-npc-card ${c.active === false ? 'is-inactive' : ''}">
                    <div class="mo-npc-head">
                        <span class="mo-npc-name">${esc(c.name)} <span class="mo-pill">${esc(c.type || 'NPC')}</span> ${sourceTag}</span>
                        <div class="mo-npc-actions">
                            <button type="button" class="cl-cwin-btn-text" data-mo-npc-describe="${idx}" title="Describe from the story (model)"><i class="fa-solid fa-book-open-reader" aria-hidden="true"></i></button>
                            <button type="button" class="cl-cwin-btn-text" data-mo-npc-reroll="${idx}" title="Roll UNE traits"><i class="fa-solid fa-dice-d6" aria-hidden="true"></i></button>
                            <button type="button" class="cl-cwin-btn-text" data-mo-npc-toggle="${idx}" title="Toggle active"><i class="fa-solid ${c.active === false ? 'fa-eye-slash' : 'fa-eye'}" aria-hidden="true"></i></button>
                            <button type="button" class="cl-cwin-btn-text" data-mo-npc-promote="${idx}" title="Promote to Lorebook Entry"><i class="fa-solid fa-book-bookmark" aria-hidden="true"></i></button>
                            <button type="button" class="cl-cwin-btn-text" data-mo-npc-compose="${idx}" title="Mention in composer"><i class="fa-solid fa-comment-dots" aria-hidden="true"></i></button>
                            <button type="button" class="cl-cwin-btn-text is-danger" data-mo-npc-del="${idx}" title="Remove"><i class="fa-solid fa-trash" aria-hidden="true"></i></button>
                        </div>
                    </div>
                    ${u.modifier ? `<div class="mo-npc-une">
                        <strong>${esc(u.modifier)} ${esc(u.noun)}</strong> · Power: ${esc(u.power_level || 'Comparable')}<br>
                        Motivation: <em>${esc(u.motivation_verb)} ${esc(u.motivation_noun)}</em>${u.mood ? ` · Mood: ${esc(u.mood)}` : ''}
                    </div>` : ''}
                    ${c.notes ? `<div class="mo-dim">${esc(c.notes)}</div>` : ''}
                </div>`;
            }).join('') : '<p class="mo-dim">No characters tracked yet. Click Roll UNE or Initialize Scene.</p>'}`;

        paneEl.querySelector('[data-mo-roll-une]').addEventListener('click', () => {
            const name = paneEl.querySelector('[data-mo-npc-name]').value.trim();
            void runPost('/une', { name, type: 'NPC', add: true }, (r) => {
                CoreAPI.showToast(`Rolled UNE NPC: ${r.npc.name}`, 'success', 3000);
            });
        });
        for (const btn of paneEl.querySelectorAll('[data-mo-npc-toggle]')) {
            btn.addEventListener('click', () => {
                const idx = Number(btn.dataset.moNpcToggle);
                const next = chars.map((c, i) => (i === idx ? { ...c, active: c.active === false } : c));
                void patchState({ characters: next });
            });
        }
        for (const btn of paneEl.querySelectorAll('[data-mo-npc-describe]')) {
            btn.addEventListener('click', () => {
                const c = chars[Number(btn.dataset.moNpcDescribe)];
                if (!c?.id) return;
                CoreAPI.showToast(`Describing ${c.name} from the story...`, 'info', 2500);
                void runPost(`/une/${encodeURIComponent(c.id)}/describe`, {}, (r) => {
                    CoreAPI.showToast(`${r.npc.name}: ${r.npc.une.modifier} ${r.npc.une.noun}`, 'success', 3500);
                });
            });
        }
        for (const btn of paneEl.querySelectorAll('[data-mo-npc-reroll]')) {
            btn.addEventListener('click', () => {
                const c = chars[Number(btn.dataset.moNpcReroll)];
                if (!c?.id) return;
                void runPost(`/une/${encodeURIComponent(c.id)}/reroll`, {}, (r) => {
                    CoreAPI.showToast(`Rolled ${r.npc.name}: ${r.npc.une.modifier} ${r.npc.une.noun}`, 'info', 3500);
                });
            });
        }
        for (const btn of paneEl.querySelectorAll('[data-mo-npc-promote]')) {
            btn.addEventListener('click', () => {
                const c = chars[Number(btn.dataset.moNpcPromote)];
                if (!c?.id) return;
                void runPost(`/une/${encodeURIComponent(c.id)}/promote`, {}, (r) => {
                    CoreAPI.showToast(`Promoted ${c.name} to lorebook "${r.worldName}"`, 'success', 4000);
                });
            });
        }
        for (const btn of paneEl.querySelectorAll('[data-mo-npc-compose]')) {
            btn.addEventListener('click', () => {
                const c = chars[Number(btn.dataset.moNpcCompose)];
                if (c) void ctx.commands.run('chat.compose', { text: c.name, mode: 'append' });
            });
        }
        for (const btn of paneEl.querySelectorAll('[data-mo-npc-del]')) {
            btn.addEventListener('click', () => {
                const idx = Number(btn.dataset.moNpcDel);
                void patchState({ characters: chars.filter((_, i) => i !== idx) });
            });
        }
    }

    function paintThreadsTab(s) {
        const threads = s.threads || [];
        paneEl.innerHTML = `
            <div class="mo-inline-form">
                <input type="text" class="glass-input" data-mo-thread-in placeholder="Add plot thread or goal...">
                <button type="button" class="cl-cwin-btn-text is-primary" data-mo-thread-add><i class="fa-solid fa-plus" aria-hidden="true"></i> Add</button>
            </div>
            ${threads.length ? threads.map((t, idx) => `
                <div class="mo-thread-row ${t.status === 'resolved' ? 'is-resolved' : ''}">
                    <span class="mo-thread-title" data-mo-th-toggle="${idx}" title="Click to toggle resolved">
                        <i class="fa-solid ${t.status === 'resolved' ? 'fa-circle-check' : 'fa-circle-dot'}" aria-hidden="true"></i> ${esc(t.title)}
                    </span>
                    <button type="button" class="cl-cwin-btn-text is-danger" data-mo-th-del="${idx}" title="Delete"><i class="fa-solid fa-xmark" aria-hidden="true"></i></button>
                </div>`).join('') : '<p class="mo-dim">No plot threads yet. Add one above or Initialize Scene.</p>'}`;

        const addThread = () => {
            const title = paneEl.querySelector('[data-mo-thread-in]').value.trim();
            if (!title) return;
            const next = [...threads, { id: `th_${Date.now().toString(36)}`, title, status: 'active' }];
            void patchState({ threads: next });
        };
        paneEl.querySelector('[data-mo-thread-add]').addEventListener('click', addThread);
        paneEl.querySelector('[data-mo-thread-in]').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addThread(); } });
        for (const el of paneEl.querySelectorAll('[data-mo-th-toggle]')) {
            el.addEventListener('click', () => {
                const idx = Number(el.dataset.moThToggle);
                const next = threads.map((t, i) => (i === idx ? { ...t, status: t.status === 'resolved' ? 'active' : 'resolved' } : t));
                void patchState({ threads: next });
            });
        }
        for (const el of paneEl.querySelectorAll('[data-mo-th-del]')) {
            el.addEventListener('click', () => {
                const idx = Number(el.dataset.moThDel);
                void patchState({ threads: threads.filter((_, i) => i !== idx) });
            });
        }
    }

    function paintLogTab() {
        const log = data.log || [];
        paneEl.innerHTML = log.length ? log.map(item => `
            <div class="mo-log-row">
                <div class="mo-log-head">
                    <span class="mo-pill">${esc(item.kind)}</span>
                    ${item.seq != null ? `<button type="button" class="cl-cwin-btn-text" data-mo-jump="${esc(item.seq)}">#${esc(item.seq)}</button>` : ''}
                </div>
                <div class="mo-log-body">${esc(item.summary || '')}</div>
            </div>`).join('') : '<p class="mo-dim">No Oracle rolls logged for this chat yet.</p>';

        for (const btn of paneEl.querySelectorAll('[data-mo-jump]')) {
            btn.addEventListener('click', () => {
                void ctx.chats.open(chatId, { seq: Number(btn.dataset.moJump) });
            });
        }
    }

    function paintPresetsTab(s) {
        const presets = data.presets || [];
        paneEl.innerHTML = `
            <div class="mo-inline-form">
                <button type="button" class="cl-cwin-btn-text is-primary" data-mo-import><i class="fa-solid fa-upload" aria-hidden="true"></i> Import JSON Preset</button>
                <button type="button" class="cl-cwin-btn-text" data-mo-export><i class="fa-solid fa-download" aria-hidden="true"></i> Export Active</button>
            </div>
            ${presets.map(p => `
                <div class="mo-card">
                    <div class="mo-npc-head">
                        <span class="mo-npc-name">${esc(p.name)} ${p.id === s.presetId ? '<span class="mo-pill is-yes">Active</span>' : ''}</span>
                        <div class="mo-npc-actions">
                            ${p.id !== s.presetId ? `<button type="button" class="cl-cwin-btn-text is-primary" data-mo-use-preset="${esc(p.id)}">Use</button>` : ''}
                            ${!p.builtIn ? `<button type="button" class="cl-cwin-btn-text is-danger" data-mo-del-preset="${esc(p.id)}"><i class="fa-solid fa-trash" aria-hidden="true"></i></button>` : ''}
                        </div>
                    </div>
                    ${p.description ? `<div class="mo-dim">${esc(p.description)}</div>` : ''}
                </div>`).join('')}`;

        paneEl.querySelector('[data-mo-import]').addEventListener('click', () => {
            dialogs.openPresetImport({ onImported: () => void follow.reload() });
        });
        paneEl.querySelector('[data-mo-export]').addEventListener('click', () => {
            void dialogs.openPresetExport(s.presetId || 'classic');
        });
        for (const btn of paneEl.querySelectorAll('[data-mo-use-preset]')) {
            btn.addEventListener('click', () => void patchState({ presetId: btn.dataset.moUsePreset }));
        }
        for (const btn of paneEl.querySelectorAll('[data-mo-del-preset]')) {
            btn.addEventListener('click', async () => {
                try {
                    await call(`/presets/${encodeURIComponent(btn.dataset.moDelPreset)}`, 'DELETE');
                    await follow.reload();
                } catch (e) {
                    CoreAPI.showToast(`Delete failed: ${e.message}`, 'error');
                }
            });
        }
    }

    return {
        show: (id) => follow.show(id),
        rest: () => follow.rest(),
        reload: () => follow.reload(),
        reloadSoon: () => follow.reloadSoon(),
        isOpen: () => follow.isOpen(),
        chatId: () => follow.chatId(),
    };
}
