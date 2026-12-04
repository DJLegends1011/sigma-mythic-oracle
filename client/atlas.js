// SPDX-License-Identifier: MIT
// Mythic Oracle v0.2.0 — Full-screen GM Atlas (shell.view) + Character Details Campaign Tab.

export function mountAtlasView(rootEl, ctx, { dialogs } = {}) {
    const { CoreAPI } = ctx;
    const esc = (v) => CoreAPI.escapeHtml(String(v ?? ''));
    const call = ctx.server.call;

    let tab = 'campaigns';
    let data = null;
    let search = '';
    let standaloneUne = null;

    rootEl.innerHTML = `
        <div class="mo-atlas">
            <header class="mo-atlas-head">
                <div>
                    <h2><i class="fa-solid fa-dice-d20" aria-hidden="true"></i> Mythic Oracle Atlas</h2>
                    <p class="mo-dim">Campaign overview, global UNE NPC codex, and visual Theme Preset builder across your library.</p>
                </div>
                <div class="mo-tabs" data-mo-atlas-tabs role="tablist">
                    <button type="button" class="mo-tab is-on" data-mo-atab="campaigns"><i class="fa-solid fa-compass" aria-hidden="true"></i> Campaigns</button>
                    <button type="button" class="mo-tab" data-mo-atab="codex"><i class="fa-solid fa-users" aria-hidden="true"></i> UNE Codex</button>
                    <button type="button" class="mo-tab" data-mo-atab="builder"><i class="fa-solid fa-sliders" aria-hidden="true"></i> Preset Builder</button>
                </div>
            </header>
            <div class="mo-atlas-body" data-mo-atlas-body></div>
        </div>`;

    const tabsEl = rootEl.querySelector('[data-mo-atlas-tabs]');
    const bodyEl = rootEl.querySelector('[data-mo-atlas-body]');

    for (const btn of tabsEl.querySelectorAll('[data-mo-atab]')) {
        btn.addEventListener('click', () => {
            tab = btn.dataset.moAtab;
            for (const b of tabsEl.querySelectorAll('[data-mo-atab]')) b.classList.toggle('is-on', b === btn);
            paint();
        });
    }

    async function refresh() {
        try {
            data = await call('/atlas');
        } catch (e) {
            data = { error: e.message };
        }
        paint();
    }

    function paint() {
        if (!data) { bodyEl.innerHTML = '<p class="mo-dim">Loading Mythic Atlas...</p>'; return; }
        if (data.error) { bodyEl.innerHTML = `<p class="mo-dim">Error: ${esc(data.error)}</p>`; return; }
        if (tab === 'campaigns') paintCampaigns();
        else if (tab === 'codex') paintCodex();
        else paintBuilder();
    }

    function paintCampaigns() {
        const list = data.campaigns || [];
        if (!list.length) {
            bodyEl.innerHTML = '<div class="mo-card"><p class="mo-dim">No Mythic Oracle campaigns yet. Open any chat, open the Mythic Oracle window, and switch it on.</p></div>';
            return;
        }
        bodyEl.innerHTML = `<div class="mo-atlas-grid">${list.map(c => `
            <article class="mo-card mo-camp-card">
                <div class="mo-npc-head">
                    <span class="mo-npc-name">${esc(c.charName || c.chatName)}</span>
                    <span class="mo-pill ${c.chaos >= 7 ? 'is-no' : 'is-event'}">Chaos ${esc(c.chaos)}/9</span>
                </div>
                <div class="mo-dim">${esc(c.chatName)} · Scene #${esc(c.sceneNumber)} · ${c.enabled ? 'Active' : 'Paused'}</div>
                ${c.sceneSummary ? `<div class="mo-npc-une">${esc(c.sceneSummary)}</div>` : ''}
                <div class="mo-roll-meta">
                    <span class="mo-pill">${esc(c.activeNpcs)} NPCs</span>
                    <span class="mo-pill">${esc(c.activeThreads)} Threads</span>
                    <button type="button" class="cl-cwin-btn-text is-primary" data-mo-open-chat="${esc(c.chatId)}">
                        <i class="fa-solid fa-arrow-up-right-from-square" aria-hidden="true"></i> Open Chat
                    </button>
                </div>
            </article>`).join('')}</div>`;
        for (const btn of bodyEl.querySelectorAll('[data-mo-open-chat]')) {
            btn.addEventListener('click', () => void ctx.chats.open(btn.dataset.moOpenChat));
        }
    }

    function paintCodex() {
        const q = search.trim().toLowerCase();
        const all = data.codex || [];
        const filtered = q ? all.filter(c => `${c.name} ${c.type} ${c.charName} ${c.une?.modifier || ''} ${c.une?.noun || ''} ${c.une?.motivation_noun || ''}`.toLowerCase().includes(q)) : all;
        bodyEl.innerHTML = `
            <div class="mo-inline-form">
                <input type="text" class="glass-input" data-mo-codex-q placeholder="Search UNE NPCs across all campaigns..." value="${esc(search)}">
                <button type="button" class="glass-btn is-primary" data-mo-standalone-une><i class="fa-solid fa-dice-d20" aria-hidden="true"></i> Roll Standalone UNE</button>
            </div>
            ${standaloneUne ? `<div class="mo-card mo-pending">
                <div class="mo-card-head"><span>Quick Rolled UNE NPC</span></div>
                <div><strong>${esc(standaloneUne.modifier)} ${esc(standaloneUne.noun)}</strong> (${esc(standaloneUne.power_level)})</div>
                <div class="mo-npc-une">Motivation: <em>${esc(standaloneUne.motivation_verb)} ${esc(standaloneUne.motivation_noun)}</em> · Mood: ${esc(standaloneUne.mood)} · Focus: ${esc(standaloneUne.discussion_focus)}</div>
            </div>` : ''}
            <div class="mo-atlas-grid">${filtered.length ? filtered.map(c => {
                const u = c.une || {};
                return `<article class="mo-npc-card">
                    <div class="mo-npc-head">
                        <span class="mo-npc-name">${esc(c.name)} <span class="mo-pill">${esc(c.type || 'NPC')}</span></span>
                        <button type="button" class="cl-cwin-btn-text" data-mo-open-chat="${esc(c.chatId)}">${esc(c.charName || 'Chat')}</button>
                    </div>
                    ${u.modifier ? `<div class="mo-npc-une"><strong>${esc(u.modifier)} ${esc(u.noun)}</strong> (${esc(u.power_level || 'Comparable')})<br>Seeks to <em>${esc(u.motivation_verb)} ${esc(u.motivation_noun)}</em>${u.mood ? ` · ${esc(u.mood)}` : ''}</div>` : ''}
                </article>`;
            }).join('') : '<p class="mo-dim">No matching UNE NPCs found.</p>'}</div>`;

        bodyEl.querySelector('[data-mo-codex-q]').addEventListener('input', (e) => { search = e.target.value; paintCodex(); });
        bodyEl.querySelector('[data-mo-standalone-une]').addEventListener('click', async () => {
            try {
                const r = await call('/une/roll', 'POST', {});
                standaloneUne = r.une;
                paintCodex();
            } catch (e) { CoreAPI.showToast(`UNE roll failed: ${e.message}`, 'error'); }
        });
        for (const btn of bodyEl.querySelectorAll('[data-mo-open-chat]')) {
            btn.addEventListener('click', () => void ctx.chats.open(btn.dataset.moOpenChat));
        }
    }

    function paintBuilder() {
        const presets = data.presets || [];
        const splitCsv = (s) => String(s || '').split(/[,\n]+/).map(x => x.trim()).filter(Boolean);
        bodyEl.innerHTML = `
            <div class="mo-card">
                <div class="mo-card-head">
                    <span>Visual Theme Preset Builder</span>
                    <button type="button" class="cl-cwin-btn-text" data-mo-import-raw><i class="fa-solid fa-file-code" aria-hidden="true"></i> Import Raw JSON</button>
                </div>
                <div class="mo-builder-grid">
                    <label class="mo-field"><span>Preset Name</span><input type="text" class="glass-input" data-mb="name" placeholder="e.g. Grimdark Pirates"></label>
                    <label class="mo-field"><span>Description</span><input type="text" class="glass-input" data-mb="description" placeholder="Short summary of the vibe..."></label>
                    <label class="mo-field"><span>Event Actions (comma-separated, blank = default)</span><textarea class="glass-input" rows="2" data-mb="actions" placeholder="Plunder, Mutiny, Maroon, Parley, Betray..."></textarea></label>
                    <label class="mo-field"><span>Event Subjects (comma-separated, blank = default)</span><textarea class="glass-input" rows="2" data-mb="subjects" placeholder="Treasure map, Storm, Navy frigate, Cursed gold..."></textarea></label>
                    <label class="mo-field"><span>UNE NPC Modifiers (comma-separated)</span><textarea class="glass-input" rows="2" data-mb="modifiers" placeholder="grizzled, superstitious, ruthless, charming..."></textarea></label>
                    <label class="mo-field"><span>UNE NPC Nouns / Roles (comma-separated)</span><textarea class="glass-input" rows="2" data-mb="nouns" placeholder="quartermaster, privateer, governor, smuggler..."></textarea></label>
                    <label class="mo-field"><span>UNE Motivation Verbs</span><textarea class="glass-input" rows="2" data-mb="mverbs" placeholder="claim, avenge, conceal, smuggle..."></textarea></label>
                    <label class="mo-field"><span>UNE Motivation Nouns</span><textarea class="glass-input" rows="2" data-mb="mnouns" placeholder="the fleet, a sunken wreck, a pardon, a rival..."></textarea></label>
                </div>
                <div class="mo-dlg-actions">
                    <button type="button" class="glass-btn is-primary" data-mb-save><i class="fa-solid fa-floppy-disk" aria-hidden="true"></i> Save Custom Preset</button>
                </div>
            </div>
            <div class="mo-card">
                <div class="mo-card-head"><span>Installed Presets (${presets.length})</span></div>
                <div class="mo-atlas-grid">${presets.map(p => `
                    <div class="mo-npc-card">
                        <div class="mo-npc-head">
                            <span class="mo-npc-name">${esc(p.name)}</span>
                            <div class="mo-npc-actions">
                                <button type="button" class="cl-cwin-btn-text" data-mb-exp="${esc(p.id)}">Export</button>
                                ${!p.builtIn ? `<button type="button" class="cl-cwin-btn-text is-danger" data-mb-del="${esc(p.id)}"><i class="fa-solid fa-trash" aria-hidden="true"></i></button>` : ''}
                            </div>
                        </div>
                        <div class="mo-dim">${esc(p.description || '')}</div>
                    </div>`).join('')}</div>
            </div>`;

        bodyEl.querySelector('[data-mo-import-raw]').addEventListener('click', () => {
            dialogs.openPresetImport({ onImported: () => void refresh() });
        });
        bodyEl.querySelector('[data-mb-save]').addEventListener('click', async () => {
            const val = (k) => bodyEl.querySelector(`[data-mb="${k}"]`)?.value || '';
            const name = val('name').trim();
            if (!name) { CoreAPI.showToast('Give your preset a name first.', 'warning'); return; }
            const payload = {
                name,
                description: val('description').trim(),
                data: {
                    eventGeneration: {
                        ...(splitCsv(val('actions')).length ? { actions: splitCsv(val('actions')) } : {}),
                        ...(splitCsv(val('subjects')).length ? { subjects: splitCsv(val('subjects')) } : {}),
                    },
                    une: {
                        ...(splitCsv(val('modifiers')).length ? { modifiers: splitCsv(val('modifiers')) } : {}),
                        ...(splitCsv(val('nouns')).length ? { nouns: splitCsv(val('nouns')) } : {}),
                        ...(splitCsv(val('mverbs')).length ? { motivation_verbs: splitCsv(val('mverbs')) } : {}),
                        ...(splitCsv(val('mnouns')).length ? { motivation_nouns: splitCsv(val('mnouns')) } : {}),
                    },
                },
            };
            try {
                await call('/presets', 'POST', payload);
                CoreAPI.showToast(`Saved custom preset "${name}"`, 'success');
                await refresh();
            } catch (e) { CoreAPI.showToast(`Save failed: ${e.message}`, 'error'); }
        });
        for (const b of bodyEl.querySelectorAll('[data-mb-exp]')) {
            b.addEventListener('click', () => void dialogs.openPresetExport(b.dataset.mbExp));
        }
        for (const b of bodyEl.querySelectorAll('[data-mb-del]')) {
            b.addEventListener('click', async () => {
                try { await call(`/presets/${encodeURIComponent(b.dataset.mbDel)}`, 'DELETE'); await refresh(); }
                catch (e) { CoreAPI.showToast(`Delete failed: ${e.message}`, 'error'); }
            });
        }
    }

    return { refresh };
}

export async function renderCharacterCampaignTab(paneEl, ctx, { character, isCurrent }) {
    const { CoreAPI } = ctx;
    const esc = (v) => CoreAPI.escapeHtml(String(v ?? ''));
    paneEl.innerHTML = '<p class="mo-dim">Loading Mythic campaigns...</p>';
    let res;
    try {
        res = await ctx.server.call(`/characters/${encodeURIComponent(character.id)}/campaigns`);
    } catch (e) {
        if (!isCurrent()) return;
        paneEl.innerHTML = `<p class="mo-dim">Could not load campaigns: ${esc(e.message)}</p>`;
        return;
    }
    if (!isCurrent()) return;
    const list = res.campaigns || [];
    if (!list.length) {
        paneEl.innerHTML = '<div class="mo-card"><p class="mo-dim">No Mythic Oracle campaigns recorded for this character yet.</p></div>';
        return;
    }
    paneEl.innerHTML = `<div class="mo-pane">${list.map(c => {
        const npcs = (c.characters || []).filter(x => x.active !== false);
        const threads = (c.threads || []).filter(x => x.status !== 'resolved');
        return `<div class="mo-card">
            <div class="mo-npc-head">
                <span class="mo-npc-name">${esc(c.chatName)}</span>
                <div class="mo-roll-meta">
                    <span class="mo-pill ${c.chaos >= 7 ? 'is-no' : 'is-event'}">Chaos ${esc(c.chaos)}/9</span>
                    <span class="mo-pill">Scene #${esc(c.sceneNumber)}</span>
                    <button type="button" class="cl-cwin-btn-text is-primary" data-mo-open-chat="${esc(c.chatId)}">Open</button>
                </div>
            </div>
            ${c.sceneSummary ? `<div class="mo-npc-une">${esc(c.sceneSummary)}</div>` : ''}
            <div class="mo-dim">Active Cast (${npcs.length}): ${npcs.map(x => esc(x.name)).join(', ') || 'None'}</div>
            <div class="mo-dim">Active Threads (${threads.length}): ${threads.map(x => esc(x.title)).join(' · ') || 'None'}</div>
        </div>`;
    }).join('')}</div>`;
    for (const btn of paneEl.querySelectorAll('[data-mo-open-chat]')) {
        btn.addEventListener('click', () => void ctx.chats.open(btn.dataset.moOpenChat));
    }
}
