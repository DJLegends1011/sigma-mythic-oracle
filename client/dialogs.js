// SPDX-License-Identifier: AGPL-3.0-only
// Native Sigma dialogs for Mythic Oracle: Quick Fate, Oracle at This Message, and Preset Import/Export.
import { ODDS_LIST } from './constants.js';

export function outcomeTone(outcome) {
    if (outcome === 'Exceptional Yes') return 'is-exc-yes';
    if (outcome === 'Yes') return 'is-yes';
    if (outcome === 'Exceptional No') return 'is-exc-no';
    return 'is-no';
}

export function renderRollLine(r, esc) {
    const trig = r.randomEventTriggered ? '<span class="mo-pill is-event">Random Event!</span>' : '';
    return `<div class="mo-roll-row">
        <div class="mo-roll-q">${esc(r.question)}</div>
        <div class="mo-roll-meta">
            <span class="mo-pill ${outcomeTone(r.outcome)}">${esc(r.outcome)}</span>
            <span class="mo-die">d100=${esc(r.roll)} / ${esc(r.chance)}%</span>
            <span class="mo-odds">${esc(r.odds)}</span>
            ${trig}
        </div>
    </div>`;
}

export function renderEventCard(ev, esc) {
    const bits = [];
    if (ev.characters?.length) bits.push(`Involving: ${ev.characters.map(c => esc(c.name)).join(', ')}`);
    if (ev.threads?.length) bits.push(`Thread: ${ev.threads.map(esc).join(', ')}`);
    const npcs = (ev.newNpcs || []).map(n => {
        const u = n.une || {};
        return `<div class="mo-event-npc"><i class="fa-solid fa-user-plus" aria-hidden="true"></i> <strong>${esc(n.name)}</strong> (${esc(n.type)}) — ${esc(u.motivation_verb || '')} ${esc(u.motivation_noun || '')}</div>`;
    }).join('');
    return `<div class="mo-event-card">
        <div class="mo-event-head"><i class="fa-solid fa-bolt" aria-hidden="true"></i> <strong>${esc(ev.focus)}</strong> <span class="mo-die">d100=${esc(ev.focusRoll)}</span></div>
        <div class="mo-event-meaning">${esc(ev.action)} + ${esc(ev.subject)}${ev.descriptor ? ` <em>(${esc(ev.descriptor)})</em>` : ''}</div>
        ${bits.length ? `<div class="mo-event-sub">${bits.join(' · ')}</div>` : ''}
        ${npcs}
    </div>`;
}

export function createDialogs(ctx, { onMutated = () => {} } = {}) {
    const { CoreAPI } = ctx;
    const esc = (v) => CoreAPI.escapeHtml(String(v ?? ''));
    const call = ctx.server.call;

    // ctx.ui.dialog reuses its body across opens: draw into a fresh child each time (sigma-ext-ui, host-reused panes)
    function openFresh(dlg, opts) {
        const body = dlg.open(opts);
        const root = document.createElement('div');
        body.replaceChildren(root);
        return root;
    }

    // ---- 1. Quick Fate Dialog
    const fateDlg = ctx.ui.dialog({
        id: 'quick-fate',
        label: 'Ask Mythic Fate Chart',
        icon: 'fa-dice-d20',
        className: 'mo-dlg-content',
    });

    function openQuickFate(chatId, opts = {}) {
        if (!chatId) { CoreAPI.showToast('Open a chat first to roll on the Fate Chart.', 'warning'); return; }
        void fateDlg.close({ force: true });
        const body = openFresh(fateDlg, { title: 'Ask the Mythic Fate Chart' });
        body.innerHTML = `
            <div class="mo-dlg-form">
                <label class="mo-field">
                    <span>Yes / No Question (about the world or an NPC)</span>
                    <input type="text" class="glass-input" data-mo-q placeholder="e.g. Is the back door unlocked?" value="${esc(opts.question || '')}">
                </label>
                <div class="mo-dlg-row">
                    <label class="mo-field">
                        <span>Odds</span>
                        <select class="cl-select-fluid" data-mo-odds>
                            ${ODDS_LIST.map(o => `<option value="${esc(o)}"${o === (opts.odds || '50/50') ? ' selected' : ''}>${esc(o)}</option>`).join('')}
                        </select>
                    </label>
                    <label class="mo-check-inline">
                        <input type="checkbox" class="cl-switch-input" data-mo-attach checked><span class="cl-switch" aria-hidden="true"></span>
                        <span>Inject verdict into next reply</span>
                    </label>
                </div>
                <div class="mo-dlg-actions">
                    <button type="button" class="glass-btn is-primary" data-mo-roll><i class="fa-solid fa-dice-d20" aria-hidden="true"></i> Roll Fate</button>
                </div>
                <div class="mo-dlg-result cl-hidden" data-mo-result></div>
            </div>`;
        const qInput = body.querySelector('[data-mo-q]');
        const oddsSel = body.querySelector('[data-mo-odds]');
        const attachChk = body.querySelector('[data-mo-attach]');
        const rollBtn = body.querySelector('[data-mo-roll]');
        const resEl = body.querySelector('[data-mo-result]');
        CoreAPI.initCustomSelect?.(oddsSel);
        qInput.focus();

        const doRoll = async () => {
            const question = qInput.value.trim();
            if (!question) { qInput.focus(); return; }
            rollBtn.disabled = true;
            try {
                const r = await call(`/chats/${encodeURIComponent(chatId)}/fate`, 'POST', {
                    question,
                    odds: oddsSel.value,
                    attachToNext: attachChk.checked,
                });
                resEl.classList.remove('cl-hidden');
                resEl.innerHTML = renderRollLine(r.roll, esc) + (r.event ? renderEventCard(r.event, esc) : '');
                onMutated(chatId);
            } catch (e) {
                CoreAPI.showToast(`Fate roll failed: ${e.message}`, 'error');
            } finally {
                rollBtn.disabled = false;
            }
        };
        rollBtn.addEventListener('click', doRoll);
        qInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); void doRoll(); } });
    }

    // ---- 2. Oracle at This Message Dialog
    const atMsgDlg = ctx.ui.dialog({
        id: 'at-message',
        label: 'Mythic Oracle at This Message',
        icon: 'fa-dice-d20',
        className: 'mo-dlg-content',
        size: true,
    });

    async function openAtMessage(chatId, seq) {
        void atMsgDlg.close({ force: true });
        let data;
        try {
            data = await call(`/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(seq)}`);
        } catch (e) {
            CoreAPI.showToast(`Could not load Oracle state: ${e.message}`, 'error');
            return;
        }
        const body = openFresh(atMsgDlg, { title: `Mythic Oracle at message #${seq}` });
        const snap = data.snapshot;
        const turn = data.turn;
        const sections = [];
        if (turn && (turn.rolls?.length || turn.events?.length)) {
            sections.push(`<section class="mo-at-sec">
                <h4>Fate Rolls & Events</h4>
                ${(turn.rolls || []).map(r => renderRollLine(r, esc)).join('')}
                ${(turn.events || []).map(ev => renderEventCard(ev, esc)).join('')}
            </section>`);
        }
        if (snap?.state) {
            const s = snap.state;
            const chars = (s.characters || []).filter(c => c.active !== false);
            const threads = (s.threads || []).filter(t => t.status !== 'resolved');
            sections.push(`<section class="mo-at-sec">
                <h4>Campaign State <span class="mo-dim">(as of #${esc(snap.seq)})</span></h4>
                <div class="mo-at-pills">
                    <span class="mo-pill">Scene #${esc(s.sceneNumber || 1)}</span>
                    <span class="mo-pill${(s.chaos || 5) >= 7 ? ' is-no' : ''}">Chaos ${esc(s.chaos || 5)}/9</span>
                </div>
                ${s.sceneSummary ? `<p class="mo-at-summary">${esc(s.sceneSummary)}</p>` : ''}
                <div class="mo-at-cols">
                    <div><strong>Active Characters (${chars.length})</strong><ul>${chars.map(c => `<li>${esc(c.name)} <span class="mo-dim">(${esc(c.type)})</span></li>`).join('') || '<li class="mo-dim">None</li>'}</ul></div>
                    <div><strong>Active Threads (${threads.length})</strong><ul>${threads.map(t => `<li>${esc(t.title)}</li>`).join('') || '<li class="mo-dim">None</li>'}</ul></div>
                </div>
            </section>`);
        }
        body.innerHTML = sections.length
            ? `<div class="mo-at-wrap">${sections.join('')}</div>`
            : '<p class="mo-dim">No Mythic Oracle snapshot or rolls recorded for this message yet.</p>';
    }

    // ---- 3. Import / Export Preset Dialog
    const presetDlg = ctx.ui.dialog({
        id: 'preset-io',
        label: 'Import / Export Theme Preset',
        icon: 'fa-file-code',
        className: 'mo-dlg-content',
        size: true,
    });

    function openPresetImport({ onImported = () => {} } = {}) {
        void presetDlg.close({ force: true });
        const body = openFresh(presetDlg, { title: 'Import Mythic Theme Preset (JSON)' });
        body.innerHTML = `
            <div class="mo-dlg-form">
                <p class="mo-dim">Paste a Sigma Mythic Oracle or NeoTavern Mythic Agents JSON preset. Missing tables automatically fall back to the default Mythic GME 2e + UNE tables.</p>
                <textarea class="glass-input mo-json-box" rows="12" spellcheck="false" data-mo-preset-json placeholder='{"name": "Dark Fantasy", "description": "...", "data": {"eventGeneration": {...}, "une": {...}}}'></textarea>
                <div class="mo-dlg-actions">
                    <button type="button" class="glass-btn is-primary" data-mo-save-preset><i class="fa-solid fa-upload" aria-hidden="true"></i> Import Preset</button>
                </div>
            </div>`;
        const box = body.querySelector('[data-mo-preset-json]');
        const btn = body.querySelector('[data-mo-save-preset]');
        btn.addEventListener('click', async () => {
            let parsed;
            try { parsed = JSON.parse(box.value); } catch (e) { CoreAPI.showToast(`Invalid JSON: ${e.message}`, 'error'); return; }
            btn.disabled = true;
            try {
                const res = await call('/presets', 'POST', parsed);
                const warn = res.warnings?.length ? ` (${res.warnings[0]})` : '';
                CoreAPI.showToast(`Imported preset "${res.preset?.name || 'Custom'}"${warn}`, res.warnings?.length ? 'warning' : 'success', warn ? 7000 : undefined);
                void presetDlg.close({ force: true });
                onImported(res.preset);
            } catch (e) {
                CoreAPI.showToast(`Import failed: ${e.message}`, 'error');
            } finally {
                btn.disabled = false;
            }
        });
    }

    // Export a stored preset by id, or an editor draft handed over as an object
    async function openPresetExport(presetId, preset = null) {
        void presetDlg.close({ force: true });
        let res = preset ? { preset } : null;
        if (!res) {
            try { res = await call(`/presets/${encodeURIComponent(presetId)}`); } catch (e) {
                CoreAPI.showToast(`Could not load preset: ${e.message}`, 'error');
                return;
            }
        }
        const body = openFresh(presetDlg, { title: `Export Preset: ${res.preset?.name || presetId || 'Draft'}` });
        const json = JSON.stringify(res.preset, null, 2);
        body.innerHTML = `
            <div class="mo-dlg-form">
                <textarea class="glass-input mo-json-box" rows="14" readonly spellcheck="false" data-mo-export-json></textarea>
                <div class="mo-dlg-actions">
                    <button type="button" class="glass-btn is-primary" data-mo-copy-json><i class="fa-solid fa-copy" aria-hidden="true"></i> Copy JSON</button>
                </div>
            </div>`;
        const box = body.querySelector('[data-mo-export-json]');
        box.value = json;
        body.querySelector('[data-mo-copy-json]').addEventListener('click', async () => {
            try { await navigator.clipboard.writeText(json); CoreAPI.showToast('Preset JSON copied', 'success'); }
            catch { box.select(); document.execCommand('copy'); CoreAPI.showToast('Preset JSON copied', 'success'); }
        });
    }

    // ---- 4. Lore Twist Dialog (lore.entry.action): a Random Event aimed at one lorebook entry
    const twistDlg = ctx.ui.dialog({
        id: 'lore-twist',
        label: 'Mythic Lore Twist',
        icon: 'fa-dice-d20',
        className: 'mo-dlg-content',
    });

    function openLoreTwist(entry, chatId, { onQueued = () => {} } = {}) {
        void twistDlg.close({ force: true });
        const label = String(entry?.comment || entry?.key?.[0] || 'Untitled entry');
        const body = openFresh(twistDlg, { title: `Lore Twist: ${label}` });
        body.innerHTML = `
            <div class="mo-dlg-form">
                <p class="mo-dim">Rolls an Event Focus and a Meaning pair aimed at this entry. Queued, it reaches the next reply as a Random Event that must touch this lore.</p>
                ${entry?.content ? `<blockquote class="mo-lore-quote">${esc(String(entry.content).slice(0, 280))}${String(entry.content).length > 280 ? '…' : ''}</blockquote>` : ''}
                <div class="mo-dlg-row">
                    ${chatId ? `<label class="mo-check-inline">
                        <input type="checkbox" class="cl-switch-input" data-mo-attach checked><span class="cl-switch" aria-hidden="true"></span>
                        <span>Queue into the open chat's next reply</span>
                    </label>` : '<span class="mo-dim">Open a chat to queue the twist into its next reply.</span>'}
                    <button type="button" class="glass-btn is-primary" data-mo-twist><i class="fa-solid fa-dice-d20" aria-hidden="true"></i> Roll Twist</button>
                </div>
                <div class="mo-dlg-result cl-hidden" data-mo-result></div>
            </div>`;
        const btn = body.querySelector('[data-mo-twist]');
        const attach = body.querySelector('[data-mo-attach]');
        const out = body.querySelector('[data-mo-result]');
        btn.addEventListener('click', async () => {
            btn.disabled = true;
            try {
                const r = await call('/lore/twist', 'POST', {
                    entry: { comment: entry?.comment || '', key: [...(entry?.key || [])], content: entry?.content || '' },
                    chatId: chatId || null,
                    attach: !!attach?.checked,
                });
                out.classList.remove('cl-hidden');
                out.innerHTML = renderEventCard(r.event, esc) + (r.queued ? '<p class="mo-dim">Queued for the next reply.</p>' : '');
                if (r.queued) onQueued(chatId);
            } catch (e) {
                CoreAPI.showToast(`Lore twist failed: ${e.message}`, 'error');
            } finally {
                btn.disabled = false;
            }
        });
    }

    return { openQuickFate, openAtMessage, openPresetImport, openPresetExport, openLoreTwist };
}
