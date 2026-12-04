// SPDX-License-Identifier: AGPL-3.0-only
// Mythic Oracle — Full-screen GM Atlas (shell.view) + Character Details Campaign Tab.
// Atlas tabs: Campaigns, UNE Codex, Preset Editor (every table of a Theme Preset, no raw JSON needed).
import { ODDS_LIST } from './constants.js';
import { LIST_FIELDS, parseList, formatList, focusGaps, focusOverlaps, draftFromPreset, payloadFromDraft } from './preset-draft.js';

const EDITOR_SECTIONS = [
    { id: 'basics', label: 'Basics', icon: 'fa-pen-to-square' },
    { id: 'fate', label: 'Fate Chart', icon: 'fa-table-cells' },
    { id: 'focus', label: 'Event Focus', icon: 'fa-bolt' },
    { id: 'meaning', label: 'Meaning', icon: 'fa-shuffle' },
    { id: 'une', label: 'UNE', icon: 'fa-users' },
];

export function mountAtlasView(rootEl, ctx, { dialogs } = {}) {
    const { CoreAPI } = ctx;
    const esc = (v) => CoreAPI.escapeHtml(String(v ?? ''));
    const call = ctx.server.call;

    let tab = 'campaigns';
    let data = null;
    let search = '';
    let standaloneUne = null;
    // Preset editor state
    let draft = null;
    let dirty = false;
    let section = 'basics';
    let chaosRow = 5;

    const root = document.createElement('div');
    root.className = 'mo-atlas';
    rootEl.replaceChildren(root);
    root.innerHTML = `
        <header class="mo-atlas-head">
            <div>
                <h2><i class="fa-solid fa-dice-d20" aria-hidden="true"></i> Mythic Oracle Atlas</h2>
                <p class="mo-dim">Campaign overview, global UNE NPC codex, and the Theme Preset editor across your library.</p>
            </div>
            <div class="mo-tabs" data-mo-atlas-tabs role="tablist">
                <button type="button" class="mo-tab is-on" data-mo-atab="campaigns"><i class="fa-solid fa-compass" aria-hidden="true"></i> Campaigns</button>
                <button type="button" class="mo-tab" data-mo-atab="codex"><i class="fa-solid fa-users" aria-hidden="true"></i> UNE Codex</button>
                <button type="button" class="mo-tab" data-mo-atab="builder"><i class="fa-solid fa-sliders" aria-hidden="true"></i> Preset Editor</button>
            </div>
        </header>
        <div class="mo-atlas-body" data-mo-atlas-body></div>`;

    const tabsEl = root.querySelector('[data-mo-atlas-tabs]');
    const bodyEl = root.querySelector('[data-mo-atlas-body]');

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

    function emptyState(icon, title, hint) {
        return `<div class="cl-empty-state">
            <i class="fa-solid ${icon} cl-empty-state-icon" aria-hidden="true"></i>
            <div class="cl-empty-state-title">${esc(title)}</div>
            <div class="cl-empty-state-hint">${esc(hint)}</div>
        </div>`;
    }

    function paintCampaigns() {
        const list = data.campaigns || [];
        if (!list.length) {
            bodyEl.innerHTML = emptyState('fa-compass', 'No campaigns yet', 'Open any chat, open the Mythic Oracle window, and switch it on.');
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

        const qEl = bodyEl.querySelector('[data-mo-codex-q]');
        qEl.addEventListener('input', (e) => {
            search = e.target.value;
            const pos = e.target.selectionStart;
            paintCodex();
            const again = bodyEl.querySelector('[data-mo-codex-q]');
            again.focus();
            again.setSelectionRange(pos, pos);
        });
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

    // ===================== Preset Editor =====================

    async function loadIntoEditor(presetId, { asCopy = false } = {}) {
        if (dirty && !(await CoreAPI.confirmDiscardEdits(`"${draft?.name || 'this preset'}"`))) return;
        try {
            const r = await call(`/presets/${encodeURIComponent(presetId)}`);
            draft = draftFromPreset(r.preset, { asCopy });
            dirty = false;
            paintBuilder();
        } catch (e) { CoreAPI.showToast(`Could not load preset: ${e.message}`, 'error'); }
    }

    function markDirty() {
        dirty = true;
        const flag = bodyEl.querySelector('[data-mo-dirty]');
        if (flag) flag.classList.remove('cl-hidden');
    }

    function paintBuilder() {
        const presets = data.presets || [];
        if (!draft) {
            bodyEl.innerHTML = `
                <div class="mo-card">
                    <div class="mo-card-head"><span>Theme Preset Editor</span></div>
                    <p class="mo-dim">Pick a preset to start from. Built-in presets open as a copy; your own presets open for editing.</p>
                    <div class="mo-inline-form">
                        <button type="button" class="cl-cwin-btn-text" data-mo-import-raw><i class="fa-solid fa-file-code" aria-hidden="true"></i> Import JSON</button>
                    </div>
                </div>
                ${presetListHtml(presets)}`;
            wirePresetList();
            bodyEl.querySelector('[data-mo-import-raw]').addEventListener('click', () => {
                dialogs.openPresetImport({ onImported: () => void refresh() });
            });
            return;
        }

        const editing = draft.id ? `Editing your preset` : `New preset${draft.baseName ? ` from ${esc(draft.baseName)}` : ''}`;
        bodyEl.innerHTML = `
            <div class="mo-card">
                <div class="mo-card-head">
                    <span>${editing} <span class="mo-pill is-event${dirty ? '' : ' cl-hidden'}" data-mo-dirty>Unsaved</span></span>
                    <button type="button" class="cl-cwin-btn-text" data-mo-close-editor><i class="fa-solid fa-xmark" aria-hidden="true"></i> Close</button>
                </div>
                <div class="mo-tabs" role="tablist">
                    ${EDITOR_SECTIONS.map(s => `<button type="button" class="mo-tab${section === s.id ? ' is-on' : ''}" data-mo-sec="${s.id}"><i class="fa-solid ${s.icon}" aria-hidden="true"></i> ${esc(s.label)}</button>`).join('')}
                </div>
                <div class="mo-editor-body" data-mo-sec-body></div>
                <div class="mo-dlg-actions mo-editor-foot">
                    <button type="button" class="glass-btn" data-mo-export-draft><i class="fa-solid fa-download" aria-hidden="true"></i> Export JSON</button>
                    ${draft.id ? '<button type="button" class="glass-btn" data-mo-save-copy><i class="fa-solid fa-copy" aria-hidden="true"></i> Save as New</button>' : ''}
                    <button type="button" class="glass-btn is-primary" data-mo-save-draft><i class="fa-solid fa-floppy-disk" aria-hidden="true"></i> ${draft.id ? 'Save Changes' : 'Save Preset'}</button>
                </div>
            </div>
            ${presetListHtml(presets)}`;

        for (const b of bodyEl.querySelectorAll('[data-mo-sec]')) {
            b.addEventListener('click', () => { section = b.dataset.moSec; paintBuilder(); });
        }
        bodyEl.querySelector('[data-mo-close-editor]').addEventListener('click', async () => {
            if (dirty && !(await CoreAPI.confirmDiscardEdits(`"${draft.name || 'this preset'}"`))) return;
            draft = null; dirty = false; paintBuilder();
        });
        bodyEl.querySelector('[data-mo-save-draft]').addEventListener('click', () => void saveDraft({ asNew: !draft.id }));
        bodyEl.querySelector('[data-mo-save-copy]')?.addEventListener('click', () => void saveDraft({ asNew: true }));
        bodyEl.querySelector('[data-mo-export-draft]').addEventListener('click', () => {
            void dialogs.openPresetExport(null, payloadFromDraft(draft));
        });
        wirePresetList();

        const sec = bodyEl.querySelector('[data-mo-sec-body]');
        if (section === 'basics') paintBasics(sec);
        else if (section === 'fate') paintFateChart(sec);
        else if (section === 'focus') paintFocus(sec);
        else if (section === 'meaning') paintLists(sec, 'eventGeneration');
        else paintLists(sec, 'une');
    }

    function presetListHtml(presets) {
        return `<div class="mo-card">
            <div class="mo-card-head"><span>Installed Presets (${presets.length})</span></div>
            <div class="mo-atlas-grid">${presets.map(p => `
                <div class="mo-npc-card">
                    <div class="mo-npc-head">
                        <span class="mo-npc-name">${esc(p.name)} ${p.builtIn ? '<span class="mo-pill">Built-in</span>' : ''}</span>
                        <div class="mo-npc-actions">
                            <button type="button" class="cl-cwin-btn-text" data-mb-edit="${esc(p.id)}" title="${p.builtIn ? 'Open a copy' : 'Edit'}"><i class="fa-solid ${p.builtIn ? 'fa-copy' : 'fa-pen-to-square'}" aria-hidden="true"></i></button>
                            <button type="button" class="cl-cwin-btn-text" data-mb-exp="${esc(p.id)}" title="Export JSON"><i class="fa-solid fa-download" aria-hidden="true"></i></button>
                            ${!p.builtIn ? `<button type="button" class="cl-cwin-btn-text is-danger" data-mb-del="${esc(p.id)}" title="Delete"><i class="fa-solid fa-trash" aria-hidden="true"></i></button>` : ''}
                        </div>
                    </div>
                    <div class="mo-dim">${esc(p.description || '')}</div>
                </div>`).join('')}</div>
        </div>`;
    }

    function wirePresetList() {
        for (const b of bodyEl.querySelectorAll('[data-mb-edit]')) {
            b.addEventListener('click', () => void loadIntoEditor(b.dataset.mbEdit));
        }
        for (const b of bodyEl.querySelectorAll('[data-mb-exp]')) {
            b.addEventListener('click', () => void dialogs.openPresetExport(b.dataset.mbExp));
        }
        for (const b of bodyEl.querySelectorAll('[data-mb-del]')) {
            b.addEventListener('click', async () => {
                const ok = await CoreAPI.showConfirm({ title: 'Delete preset?', message: 'Chats using it fall back to the default preset.', confirmLabel: 'Delete', danger: true });
                if (!ok) return;
                try {
                    await call(`/presets/${encodeURIComponent(b.dataset.mbDel)}`, 'DELETE');
                    if (draft?.id === b.dataset.mbDel) { draft = null; dirty = false; }
                    await refresh();
                } catch (e) { CoreAPI.showToast(`Delete failed: ${e.message}`, 'error'); }
            });
        }
    }

    async function saveDraft({ asNew }) {
        const payload = payloadFromDraft(draft);
        if (!payload.name) { section = 'basics'; paintBuilder(); CoreAPI.showToast('Give your preset a name first.', 'warning'); return; }
        try {
            const r = asNew
                ? await call('/presets', 'POST', payload)
                : await call(`/presets/${encodeURIComponent(draft.id)}`, 'PUT', payload);
            draft.id = r.id;
            dirty = false;
            const warn = r.warnings?.length ? ` ${r.warnings.join('; ')}` : '';
            CoreAPI.showToast(`Saved preset "${payload.name}".${warn}`, warn ? 'warning' : 'success', warn ? 7000 : 3000);
            data = await call('/atlas').catch(() => data);
            paintBuilder();
        } catch (e) {
            // the server names the table and row that failed validation
            CoreAPI.showToast(`Save failed: ${e.message}`, 'error', 7000);
        }
    }

    function paintBasics(sec) {
        sec.innerHTML = `
            <div class="mo-builder-grid">
                <label class="mo-field"><span>Preset name</span><input type="text" class="glass-input" maxlength="64" data-mb-name value="${esc(draft.name)}" placeholder="e.g. Grimdark Pirates"></label>
                <label class="mo-field"><span>Description</span><input type="text" class="glass-input" maxlength="240" data-mb-desc value="${esc(draft.description)}" placeholder="Short summary of the vibe..."></label>
            </div>
            <p class="mo-dim">An Event Focus targets tracked characters by their type: <code>random_rival</code> picks a tracked character whose type is Rival, <code>new_rival</code> rolls a new UNE character of that type.</p>`;
        sec.querySelector('[data-mb-name]').addEventListener('input', (e) => { draft.name = e.target.value; markDirty(); });
        sec.querySelector('[data-mb-desc]').addEventListener('input', (e) => { draft.description = e.target.value; markDirty(); });
    }

    function paintFateChart(sec) {
        const chart = draft.data.fateChart || (draft.data.fateChart = {});
        const row = chart[String(chaosRow)] || (chart[String(chaosRow)] = {});
        const pips = Array.from({ length: 9 }, (_, i) => {
            const n = i + 1;
            const on = n === chaosRow;
            return `<button type="button" class="mo-chaos-pip${on ? ' is-active' : ''}${n >= 7 ? ' is-high' : ''}" data-mb-chaos="${n}">${n}</button>`;
        }).join('');
        sec.innerHTML = `
            <p class="mo-dim">A d100 at or under <strong>Yes ≤</strong> is a Yes; at or under <strong>Exc. Yes ≤</strong> an Exceptional Yes. A No at or over <strong>Exc. No ≥</strong> is an Exceptional No (0 = never).</p>
            <div class="mo-card-head"><span>Chaos Factor row</span></div>
            <div class="mo-chaos-bar">${pips}</div>
            <div class="mo-table-wrap">
                <table class="mo-table">
                    <thead><tr><th>Odds</th><th>Yes ≤</th><th>Exc. Yes ≤</th><th>Exc. No ≥</th></tr></thead>
                    <tbody>${ODDS_LIST.map(odds => {
                        const e = row[odds] || { chance: 0, exceptional_yes: 0, exceptional_no: 0 };
                        return `<tr>
                            <th scope="row">${esc(odds)}</th>
                            <td><input type="number" class="glass-input mo-num" min="-100" max="200" data-mb-cell="${esc(odds)}|chance" value="${esc(e.chance)}"></td>
                            <td><input type="number" class="glass-input mo-num" min="0" max="100" data-mb-cell="${esc(odds)}|exceptional_yes" value="${esc(e.exceptional_yes)}"></td>
                            <td><input type="number" class="glass-input mo-num" min="0" max="101" data-mb-cell="${esc(odds)}|exceptional_no" value="${esc(e.exceptional_no)}"></td>
                        </tr>`;
                    }).join('')}</tbody>
                </table>
            </div>`;
        for (const b of sec.querySelectorAll('[data-mb-chaos]')) {
            b.addEventListener('click', () => { chaosRow = Number(b.dataset.mbChaos); paintFateChart(sec); });
        }
        for (const inp of sec.querySelectorAll('[data-mb-cell]')) {
            inp.addEventListener('input', () => {
                const [odds, field] = inp.dataset.mbCell.split('|');
                row[odds] = { ...(row[odds] || { chance: 0, exceptional_yes: 0, exceptional_no: 0 }), [field]: Number(inp.value) };
                markDirty();
            });
        }
    }

    function paintFocus(sec) {
        const eg = draft.data.eventGeneration || (draft.data.eventGeneration = {});
        const focuses = eg.focuses || (eg.focuses = []);
        const gaps = focusGaps(focuses);
        const overlaps = focusOverlaps(focuses);
        const coverage = [
            gaps.length ? `<span class="mo-pill is-no">Uncovered rolls: ${esc(gaps.join(', '))}</span>` : '<span class="mo-pill is-yes">Covers 1-100</span>',
            overlaps.length ? `<span class="mo-pill is-event">Overlap at ${esc(overlaps.slice(0, 8).join(', '))}${overlaps.length > 8 ? '…' : ''} (first row wins)</span>` : '',
        ].join(' ');
        sec.innerHTML = `
            <p class="mo-dim">Each row claims a d100 range. The action is an expression over <code>random_&lt;type&gt;</code>, <code>new_&lt;type&gt;</code> and <code>random_thread</code> joined with <code>and</code> / <code>or</code> and brackets, e.g. <code>new_npc and (random_thread or random_pc)</code>. Leave it blank for a focus that names nobody.</p>
            <div class="mo-roll-meta" data-mb-coverage>${coverage}</div>
            <div class="mo-table-wrap">
                <table class="mo-table">
                    <thead><tr><th>Min</th><th>Max</th><th>Focus</th><th>Action expression</th><th aria-label="Remove"></th></tr></thead>
                    <tbody>${focuses.map((f, i) => `<tr>
                        <td><input type="number" class="glass-input mo-num" min="1" max="100" data-mb-f="${i}|min" value="${esc(f.min)}"></td>
                        <td><input type="number" class="glass-input mo-num" min="1" max="100" data-mb-f="${i}|max" value="${esc(f.max)}"></td>
                        <td><input type="text" class="glass-input" maxlength="80" data-mb-f="${i}|focus" value="${esc(f.focus)}"></td>
                        <td><input type="text" class="glass-input mo-mono" maxlength="200" data-mb-f="${i}|action" value="${esc(f.action || '')}" placeholder="(none)"></td>
                        <td><button type="button" class="cl-cwin-btn-text is-danger" data-mb-fdel="${i}" title="Remove row"><i class="fa-solid fa-trash" aria-hidden="true"></i></button></td>
                    </tr>`).join('')}</tbody>
                </table>
            </div>
            <div class="mo-inline-form"><button type="button" class="cl-cwin-btn-text" data-mb-fadd><i class="fa-solid fa-plus" aria-hidden="true"></i> Add row</button></div>`;

        const repaintCoverage = () => {
            const g = focusGaps(focuses);
            const o = focusOverlaps(focuses);
            sec.querySelector('[data-mb-coverage]').innerHTML = [
                g.length ? `<span class="mo-pill is-no">Uncovered rolls: ${esc(g.join(', '))}</span>` : '<span class="mo-pill is-yes">Covers 1-100</span>',
                o.length ? `<span class="mo-pill is-event">Overlap at ${esc(o.slice(0, 8).join(', '))}${o.length > 8 ? '…' : ''} (first row wins)</span>` : '',
            ].join(' ');
        };
        for (const inp of sec.querySelectorAll('[data-mb-f]')) {
            inp.addEventListener('input', () => {
                const [i, field] = inp.dataset.mbF.split('|');
                const f = focuses[Number(i)];
                f[field] = field === 'min' || field === 'max' ? Number(inp.value) : inp.value;
                markDirty();
                if (field === 'min' || field === 'max') repaintCoverage();
            });
        }
        for (const b of sec.querySelectorAll('[data-mb-fdel]')) {
            b.addEventListener('click', () => { focuses.splice(Number(b.dataset.mbFdel), 1); markDirty(); paintFocus(sec); });
        }
        sec.querySelector('[data-mb-fadd]').addEventListener('click', () => {
            const last = focuses[focuses.length - 1];
            const min = Math.min(100, (Number(last?.max) || 0) + 1);
            focuses.push({ min, max: 100, focus: 'New focus', action: '' });
            markDirty();
            paintFocus(sec);
        });
    }

    function paintLists(sec, group) {
        const fields = LIST_FIELDS.filter(f => f.group === group);
        const bucket = draft.data[group] || (draft.data[group] = {});
        sec.innerHTML = `
            <p class="mo-dim">One entry per line. A list left empty falls back to the standard Mythic GME 2e / UNE table.</p>
            <div class="mo-builder-grid">${fields.map(f => `
                <label class="mo-field">
                    <span>${esc(f.label)} <span class="mo-dim" data-mb-count="${f.key}">(${(bucket[f.key] || []).length})</span></span>
                    <textarea class="glass-input" rows="7" spellcheck="false" data-mb-list="${f.key}" placeholder="${esc(f.hint)}">${esc(formatList(bucket[f.key]))}</textarea>
                </label>`).join('')}
            </div>`;
        for (const ta of sec.querySelectorAll('[data-mb-list]')) {
            ta.addEventListener('input', () => {
                const k = ta.dataset.mbList;
                bucket[k] = parseList(ta.value);
                sec.querySelector(`[data-mb-count="${k}"]`).textContent = `(${bucket[k].length})`;
                markDirty();
            });
        }
    }

    return { refresh };
}

export async function renderCharacterCampaignTab(paneEl, ctx, { character, isCurrent }) {
    const { CoreAPI } = ctx;
    const esc = (v) => CoreAPI.escapeHtml(String(v ?? ''));
    // The details pane is reused across characters: draw into a fresh child each time
    const root = document.createElement('div');
    paneEl.replaceChildren(root);
    root.innerHTML = '<p class="mo-dim">Loading Mythic campaigns...</p>';
    let res;
    try {
        res = await ctx.server.call(`/characters/${encodeURIComponent(character.id)}/campaigns`);
    } catch (e) {
        if (!isCurrent()) return;
        root.innerHTML = `<p class="mo-dim">Could not load campaigns: ${esc(e.message)}</p>`;
        return;
    }
    if (!isCurrent()) return;
    const list = res.campaigns || [];
    if (!list.length) {
        root.innerHTML = `<div class="cl-empty-state">
            <i class="fa-solid fa-dice-d20 cl-empty-state-icon" aria-hidden="true"></i>
            <div class="cl-empty-state-title">No Mythic campaigns</div>
            <div class="cl-empty-state-hint">Switch Mythic Oracle on in one of this character's chats.</div>
        </div>`;
        return;
    }
    root.innerHTML = `<div class="mo-pane">${list.map(c => {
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
    for (const btn of root.querySelectorAll('[data-mo-open-chat]')) {
        btn.addEventListener('click', () => void ctx.chats.open(btn.dataset.moOpenChat));
    }
}
