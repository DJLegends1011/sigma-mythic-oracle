// SPDX-License-Identifier: AGPL-3.0-only
// Mythic Oracle — Client half for Project Σ (API 2.12+).
// Wires composer.send pre-flight analyzer, message.enhance badges (reroll / flip / strict regenerate),
// swipe & regenerate sync, tabbed chat.window, actions, OOC Assistant roll block, commands, shortcuts, settings.
import { mountOraclePanel } from './panel.js';
import { createDialogs, renderRollLine, renderEventCard } from './dialogs.js';
import { mountAtlasView, renderCharacterCampaignTab } from './atlas.js';
import { ODDS_LIST } from './constants.js';

const ID = 'mythic-oracle';
const SYNC_MODES = new Set(['swipe', 'regenerate']);

// Outside-ctx state that dispose() tears down (ctx registrations are undone by the host itself)
let teardown = () => {};

export default {
    init(ctx) {
        const { CoreAPI } = ctx;
        const esc = (v) => CoreAPI.escapeHtml(String(v ?? ''));
        const call = ctx.server.call;
        const chatPath = (chatId, sub = '') => `/chats/${encodeURIComponent(chatId)}${sub}`;

        // Per-chat cache of { state, turns } so message.enhance and composer.send stay snappy
        const cache = new Map();
        const loading = new Map();
        const syncTimers = new Map();
        let activeChatId = null;
        let panel = null;
        let atlasView = null;

        teardown = () => {
            for (const t of syncTimers.values()) clearTimeout(t);
            syncTimers.clear();
            cache.clear();
            loading.clear();
            panel = null;
            atlasView = null;
        };

        function remember(chatId, payload) {
            if (!chatId || !payload) return payload;
            cache.set(chatId, payload);
            return payload;
        }

        function loadChat(chatId) {
            if (!chatId) return Promise.resolve(null);
            if (cache.has(chatId)) return Promise.resolve(cache.get(chatId));
            if (!loading.has(chatId)) {
                loading.set(chatId, call(chatPath(chatId))
                    .then(r => remember(chatId, r))
                    .catch(() => null)
                    .finally(() => loading.delete(chatId)));
            }
            return loading.get(chatId);
        }

        // One place that forgets a chat's cached state and refreshes what shows it
        function invalidate(chatId, { soon = false, repaint = false, seq } = {}) {
            if (!chatId) return;
            cache.delete(chatId);
            if (panel?.isOpen() && panel.chatId() === chatId) {
                if (soon) panel.reloadSoon(); else void panel.reload();
            }
            if (repaint && chatId === activeChatId) ctx.messages.repaint(seq);
        }

        const dialogs = createDialogs(ctx, {
            onMutated: (cid) => invalidate(cid, { repaint: true }),
        });

        // ---- 1. Tabbed GM Console (chat.window)
        ctx.ui.addChatWindow({
            id: 'oracle',
            label: 'Mythic Oracle',
            icon: 'fa-dice-d20',
            min: { w: 26, h: 34 },
            size: { w: 34, h: 74 },
            render(bodyEl) {
                panel = mountOraclePanel(bodyEl, ctx, {
                    dialogs,
                    onStateChanged: (cid, next) => {
                        remember(cid, next);
                        ctx.ui.refresh('composer.action');
                    },
                });
            },
            onOpen: ({ chatId }) => { activeChatId = chatId; return panel?.show(chatId); },
            onClose: () => panel?.rest(),
        });

        // ---- 2. Before-send Fate Analyzer (composer.send async filter, highest-first so it sees others' text)
        ctx.hooks.add('composer.send', async (text, context) => {
            const chatId = context?.chatId;
            if (!chatId || !String(text || '').trim()) return undefined;
            if (ctx.settings.get('autoAnalyze') === false) return undefined;
            const cached = await loadChat(chatId);
            if (!cached?.state?.enabled) return undefined;

            const slow = setTimeout(() => CoreAPI.showToast('Mythic Oracle: consulting the Fate Chart...', 'info', 2500), 1200);
            try {
                const res = await call(chatPath(chatId, '/analyze'), 'POST', { text });
                if (res?.turn) {
                    const rolls = res.turn.rolls || [];
                    const events = res.turn.events || [];
                    if (rolls.length || events.length) {
                        const summary = rolls.map(r => `${r.outcome} (${r.roll})`).join(' · ');
                        const evTag = events.length ? ` · Event: ${events[0].focus}` : '';
                        CoreAPI.showToast(`Mythic Oracle: ${summary}${evTag}`, events.length ? 'warning' : 'info', 4500);
                    }
                    invalidate(chatId, { soon: true });
                }
            } catch (e) {
                ctx.log('analyze failed', e);
                CoreAPI.showToast(`Mythic Oracle: analyzer failed (${e.message}), sending normally`, 'error', 5000);
            } finally {
                clearTimeout(slow);
            }
            return undefined;
        }, { priority: -100 });

        // ---- 3. Collapsible Fate Roll badge under user messages (message.enhance)
        ctx.hooks.add('message.enhance', async ({ chatId, el, message, seq }) => {
            if (!message?.is_user || !el || !chatId) return;
            const data = await loadChat(chatId);
            el.querySelector('.mo-turn-badge')?.remove();
            if (!data?.turns?.length) return;
            const digest = ctx.messages.digest(ctx.messages.shown(message));
            const turn = data.turns.find(t => (t.seq != null && t.seq === seq) || t.msgDigest === digest);
            if (!turn || (!turn.rolls?.length && !turn.events?.length)) return;
            const textEl = el.querySelector('.chat-conv-msg-text');
            if (!textEl) return;

            const rolls = turn.rolls || [];
            const events = turn.events || [];
            const softened = !!turn.audit?.softened;
            const labelBits = [];
            if (rolls.length) labelBits.push(rolls.map(r => `${r.outcome} (${r.roll})`).join(', '));
            if (events.length) labelBits.push(`${events.length} Random Event${events.length > 1 ? 's' : ''}`);

            const auditHtml = softened ? `
                <div class="mo-audit">
                    <i class="fa-solid fa-triangle-exclamation" aria-hidden="true"></i>
                    <span>The reply may have softened a locked No (${esc((turn.audit.hits || []).join(', '))}).${turn.strict ? ' Strict retry is on.' : ''}</span>
                    ${turn.id ? '<button type="button" class="cl-cwin-btn-text" data-mo-strict><i class="fa-solid fa-gavel" aria-hidden="true"></i> Regenerate strictly</button>' : ''}
                </div>` : '';

            const details = document.createElement('details');
            details.className = 'cl-reasoning mo-turn-badge';
            if (softened) details.classList.add('is-flagged');
            details.innerHTML = `
                <summary><i class="fa-solid ${softened ? 'fa-triangle-exclamation' : 'fa-dice-d20'}" aria-hidden="true"></i> Mythic Oracle: ${esc(labelBits.join(' · '))}</summary>
                <div class="cl-reasoning-body">
                    ${auditHtml}
                    ${rolls.map((r, idx) => `
                        <div>
                            ${renderRollLine(r, esc)}
                            ${turn.id ? `<div class="mo-roll-tools">
                                <button type="button" class="cl-cwin-btn-text" data-mo-reroll="${idx}"><i class="fa-solid fa-dice" aria-hidden="true"></i> Reroll</button>
                                <button type="button" class="cl-cwin-btn-text" data-mo-flip="${idx}"><i class="fa-solid fa-repeat" aria-hidden="true"></i> Flip ${r.outcome.includes('Yes') ? 'No' : 'Yes'}</button>
                                <button type="button" class="cl-cwin-btn-text" data-mo-regen><i class="fa-solid fa-feather" aria-hidden="true"></i> Rewrite Reply</button>
                            </div>` : ''}
                        </div>`).join('')}
                    ${events.map(ev => renderEventCard(ev, esc)).join('')}
                </div>`;
            if (softened) details.open = true;
            if (turn.id) {
                const turnPath = chatPath(chatId, `/turns/${encodeURIComponent(turn.id)}`);
                for (const b of details.querySelectorAll('[data-mo-reroll]')) {
                    b.addEventListener('click', async () => {
                        const idx = Number(b.dataset.moReroll);
                        b.disabled = true;
                        try {
                            const r = await call(`${turnPath}/rolls/${idx}/reroll`, 'POST', {});
                            const past = r.appliedToLive === false ? ' (past turn: the live campaign is unchanged)' : '';
                            CoreAPI.showToast(`Rerolled: ${r.roll.outcome} (d100=${r.roll.roll})${past}`, 'info', 4000);
                            invalidate(chatId, { repaint: true, seq });
                        } catch (e) { CoreAPI.showToast(`Reroll failed: ${e.message}`, 'error'); b.disabled = false; }
                    });
                }
                for (const b of details.querySelectorAll('[data-mo-flip]')) {
                    b.addEventListener('click', async () => {
                        const idx = Number(b.dataset.moFlip);
                        const cur = rolls[idx]?.outcome || 'No';
                        const next = cur.includes('Yes') ? 'No' : 'Yes';
                        b.disabled = true;
                        try {
                            await call(`${turnPath}/rolls/${idx}/override`, 'PATCH', { outcome: next });
                            CoreAPI.showToast(`Overrode verdict -> ${next}`, 'info', 3000);
                            invalidate(chatId, { repaint: true, seq });
                        } catch (e) { CoreAPI.showToast(`Override failed: ${e.message}`, 'error'); b.disabled = false; }
                    });
                }
                for (const b of details.querySelectorAll('[data-mo-regen]')) {
                    b.addEventListener('click', () => void ctx.commands.run('chat.regenerate'));
                }
                details.querySelector('[data-mo-strict]')?.addEventListener('click', async (e) => {
                    const b = e.currentTarget;
                    b.disabled = true;
                    try {
                        await call(`${turnPath}/strict`, 'POST', { on: true });
                        invalidate(chatId);
                        const ok = await ctx.commands.run('chat.regenerate');
                        if (ok === false) CoreAPI.showToast('Strict retry is on; press Regenerate once the chat is idle.', 'info', 4000);
                    } catch (err) { CoreAPI.showToast(`Strict retry failed: ${err.message}`, 'error'); b.disabled = false; }
                });
            }
            textEl.after(details);
        });

        // ---- 4. OOC Assistant interactive roll card (assistant.block)
        ctx.ui.contribute('assistant.block', {
            id: 'roll',
            render(el, { chatId, text }) {
                let spec;
                try { spec = JSON.parse(text); } catch { spec = { question: String(text || '').trim(), odds: '50/50' }; }
                const q = String(spec?.question || '').trim().slice(0, 300);
                const odds = ODDS_LIST.includes(spec?.odds) ? spec.odds : '50/50';
                if (!q) return;
                const root = document.createElement('div');
                root.className = 'mo-asst-card';
                root.innerHTML = `
                    <div class="mo-asst-head">
                        <span><i class="fa-solid fa-dice-d20" aria-hidden="true"></i> <strong>Suggested Fate Roll</strong> (${esc(odds)})</span>
                        <button type="button" class="cl-cwin-btn-text is-primary" data-mo-asst-go ${chatId ? '' : 'disabled'}>Roll Now</button>
                    </div>
                    <div>${esc(q)}</div>
                    <div class="mo-asst-out cl-hidden" data-mo-asst-out></div>`;
                el.replaceChildren(root);
                const btn = root.querySelector('[data-mo-asst-go]');
                const out = root.querySelector('[data-mo-asst-out]');
                btn?.addEventListener('click', async () => {
                    if (!chatId) return;
                    btn.disabled = true;
                    try {
                        const r = await call(chatPath(chatId, '/fate'), 'POST', { question: q, odds, attachToNext: true });
                        out.classList.remove('cl-hidden');
                        out.innerHTML = renderRollLine(r.roll, esc) + (r.event ? renderEventCard(r.event, esc) : '');
                        invalidate(chatId);
                    } catch (e) {
                        CoreAPI.showToast(`Roll failed: ${e.message}`, 'error');
                        btn.disabled = false;
                    }
                });
            },
        });

        // ---- 5. Action slots: composer, message, chat
        ctx.ui.addAction('composer', {
            id: 'ask-fate',
            label: 'Ask Mythic Fate',
            icon: 'fa-dice-d20',
            when: ({ chatId }) => !!chatId,
            run: ({ chatId }) => dialogs.openQuickFate(chatId),
        });

        ctx.ui.addAction('message', {
            id: 'at-message',
            label: 'Oracle at This Message',
            icon: 'fa-dice-d20',
            run: ({ chatId, seq }) => dialogs.openAtMessage(chatId, seq),
        });

        async function sceneCheck(chatId) {
            if (!chatId) return;
            try {
                const r = await call(chatPath(chatId, '/scene-check'), 'POST', { attachToNext: true });
                CoreAPI.showToast(`Scene #${r.state.sceneNumber}: ${r.check.kind.toUpperCase()} (d10=${r.check.roll} vs Chaos ${r.check.chaos})`, r.check.kind === 'expected' ? 'info' : 'warning', 5000);
                invalidate(chatId);
            } catch (e) { CoreAPI.showToast(`Scene check failed: ${e.message}`, 'error'); }
        }

        async function randomEvent(chatId) {
            if (!chatId) return;
            try {
                const r = await call(chatPath(chatId, '/event'), 'POST', { attachToNext: true });
                CoreAPI.showToast(`Random Event: ${r.event.focus} — ${r.event.action} + ${r.event.subject}`, 'warning', 5500);
                invalidate(chatId);
            } catch (e) { CoreAPI.showToast(`Random event failed: ${e.message}`, 'error'); }
        }

        async function toggleChat(chatId) {
            if (!chatId) return;
            try {
                const cur = await call(chatPath(chatId));
                const nextEnabled = !cur?.state?.enabled;
                await call(chatPath(chatId), 'PATCH', { enabled: nextEnabled });
                invalidate(chatId);
                CoreAPI.showToast(`Mythic Oracle ${nextEnabled ? 'enabled' : 'paused'} for this chat`, 'info', 3000);
            } catch (e) { CoreAPI.showToast(`Toggle failed: ${e.message}`, 'error'); }
        }

        ctx.ui.addAction('chat', {
            id: 'scene-check',
            label: 'Mythic: New Scene Check',
            icon: 'fa-clapperboard',
            run: ({ chatId }) => sceneCheck(chatId),
        });

        ctx.ui.addAction('chat', {
            id: 'random-event',
            label: 'Mythic: Roll Random Event',
            icon: 'fa-bolt',
            run: ({ chatId }) => randomEvent(chatId),
        });

        // ---- 5b. Full-screen Atlas (shell.view), Library Card Badge, Character Details Tab, Lore & Chat Card Actions
        ctx.ui.contribute('shell.view', {
            id: 'atlas',
            label: 'Mythic Atlas',
            icon: 'fa-dice-d20',
            render(el) { atlasView = mountAtlasView(el, ctx, { dialogs }); },
            enter() { return atlasView?.refresh(); },
            refresh() { return atlasView?.refresh(); },
        });

        ctx.ui.contribute('character.card.badge', {
            id: 'chaos',
            render(row) {
                const meta = row?.ext?.[ID];
                const campaigns = Number(meta?.campaigns || 0);
                if (!campaigns) return null;
                const chaos = Number(meta?.chaos || 5);
                const tone = chaos >= 9 ? 'danger' : (chaos >= 7 ? 'warning' : 'accent');
                return { icon: 'fa-dice-d20', label: `Chaos ${chaos}/9`, tone };
            },
        });

        ctx.ui.contribute('character.details.tab', {
            id: 'campaigns',
            label: 'Mythic',
            icon: 'fa-dice-d20',
            render: (pane, tabCtx) => renderCharacterCampaignTab(pane, ctx, tabCtx),
        });

        ctx.ui.addAction('lore', {
            id: 'roll-twist',
            label: 'Mythic: Roll Lore Twist',
            icon: 'fa-dice-d20',
            run: ({ entry, chatId }) => dialogs.openLoreTwist(entry, chatId || activeChatId, {
                onQueued: (cid) => invalidate(cid),
            }),
        });

        ctx.ui.addAction('chatCard', {
            id: 'toggle-oracle',
            label: 'Toggle Mythic Oracle',
            icon: 'fa-dice-d20',
            when: ({ chatId }) => !!chatId,
            run: ({ chatId }) => toggleChat(chatId),
        });

        // ---- 6. Commands & Keyboard Shortcuts
        ctx.commands.register('ask-fate', () => dialogs.openQuickFate(activeChatId), { title: 'Mythic Oracle: Ask Fate Chart' });
        ctx.commands.register('scene-check', () => sceneCheck(activeChatId), { title: 'Mythic Oracle: New Scene Check' });
        ctx.commands.register('random-event', () => randomEvent(activeChatId), { title: 'Mythic Oracle: Roll Random Event' });
        ctx.commands.register('toggle-chat', () => toggleChat(activeChatId), { title: 'Mythic Oracle: Toggle for Current Chat' });

        ctx.keys.register({ id: 'ask-fate', label: 'Ask Mythic Fate Chart', key: 'Alt+Shift+F', scope: 'conversation', run: () => dialogs.openQuickFate(activeChatId) });
        ctx.keys.register({ id: 'scene-check', label: 'Mythic New Scene Check', key: 'Alt+Shift+S', scope: 'conversation', run: () => void sceneCheck(activeChatId) });
        ctx.keys.register({ id: 'random-event', label: 'Mythic Roll Random Event', key: 'Alt+Shift+E', scope: 'conversation', run: () => void randomEvent(activeChatId) });

        // ---- 7. Live event syncing
        ctx.events.on('conversation.changed', ({ chatId }) => {
            activeChatId = chatId || null;
            if (chatId) void loadChat(chatId);
            if (panel?.isOpen() && chatId && chatId !== panel.chatId()) void panel.show(chatId);
        });
        ctx.events.on('chat.updated', ({ ids, fields }) => {
            const own = (fields || []).filter(f => f.startsWith(`${ID}.`));
            if (!own.length) return;
            for (const cid of ids) invalidate(cid, { repaint: true });
            // reply.final reports audit + log only when it flagged a softened No
            if (own.includes(`${ID}.audit`) && own.includes(`${ID}.log`) && ids.includes(activeChatId)) {
                CoreAPI.showToast('Mythic Oracle: the reply may have softened a locked No. Open the roll badge to retry strictly.', 'warning', 6000);
            }
        });
        for (const ev of ['message.created', 'message.updated', 'message.deleted']) {
            ctx.events.on(ev, ({ chatId }) => invalidate(chatId, { soon: true }));
        }

        // Swipe / regenerate: the campaign follows the reply that is shown (the server keeps one snapshot per reply text)
        function syncSwipe(chatId, seq) {
            if (!chatId) return;
            clearTimeout(syncTimers.get(chatId));
            // quick swipes through several alternates settle on the last one shown
            syncTimers.set(chatId, setTimeout(async () => {
                syncTimers.delete(chatId);
                const data = await loadChat(chatId);
                if (!data?.state?.enabled) return;
                try {
                    const r = await call(chatPath(chatId, '/swipe-sync'), 'POST', Number.isInteger(seq) ? { seq } : {});
                    if (r?.synced) invalidate(chatId);
                } catch (e) { ctx.log('swipe sync failed', e); }
            }, 250));
        }
        ctx.events.on('message.swiped', ({ chatId, seq }) => syncSwipe(chatId, seq));
        ctx.events.on('generation.ended', ({ chatId, mode, seq }) => {
            if (SYNC_MODES.has(mode)) syncSwipe(chatId, seq);
        });

        // ---- 8. Settings Section
        ctx.ui.addSettingsSection((el) => {
            const get = (k) => ctx.settings.get(k);
            el.innerHTML = `
                <div class="settings-row">
                    <label><input type="checkbox" class="cl-switch-input" data-mo-chk="enabledByDefault"><span class="cl-switch" aria-hidden="true"></span> Enable Mythic Oracle by default in new chats</label>
                </div>
                <div class="settings-row">
                    <label><input type="checkbox" class="cl-switch-input" data-mo-chk="autoAnalyze"><span class="cl-switch" aria-hidden="true"></span> Auto-analyze incoming messages before send</label>
                    <span class="settings-hint">Extracts uncertain Yes/No Fate questions and rolls real d100 dice before the reply generates. Regenerate & swipe reuse the locked roll.</span>
                </div>
                <div class="settings-row">
                    <label><input type="checkbox" class="cl-switch-input" data-mo-chk="autoSceneUpdate"><span class="cl-switch" aria-hidden="true"></span> Auto-update Scene, NPCs & Chaos after replies</label>
                    <span class="settings-hint">Runs a background Scene Director job after each reply, swipe and regenerate to adjust Chaos Factor, track new NPCs (with UNE profiles), and update plot threads. Swiping back to an earlier reply restores that reply's campaign state.</span>
                </div>
                <div class="settings-row">
                    <label><input type="checkbox" class="cl-switch-input" data-mo-chk="softeningCheck"><span class="cl-switch" aria-hidden="true"></span> Flag replies that soften a locked No</label>
                    <span class="settings-hint">Reads each finished reply for rescue phrasing ("luckily", "just in time", "somehow manages") after a No or Exceptional No, marks the roll badge, and offers a strict regenerate. The reply itself is never changed.</span>
                </div>
                <div class="settings-row">
                    <label><input type="checkbox" class="cl-switch-input" data-mo-chk="virtualLorebook"><span class="cl-switch" aria-hidden="true"></span> Virtual Lorebook (inject UNE NPCs &amp; Threads on keyword match)</label>
                    <span class="settings-hint">Exposes active UNE profiles and plot threads to Sigma's lore engine as <code>ext:mythic-oracle:cast</code> so off-screen NPCs activate automatically when mentioned.</span>
                </div>
                <div class="settings-row">
                    <label><input type="checkbox" class="cl-switch-input" data-mo-chk="strictAntiBias"><span class="cl-switch" aria-hidden="true"></span> Strict Anti-Sycophancy Calibration</label>
                    <span class="settings-hint">Pushes the Fate Analyzer to pick realistic/lower odds tiers instead of inflating chances in the player's favor.</span>
                </div>
                <div class="settings-row">
                    <label>Fate Analyzer connection (fast, instruction-following model)</label>
                    <select class="cl-select-fluid" data-mo-profile="analyzerProfileId"><option value="">The one the chat uses</option></select>
                </div>
                <div class="settings-row">
                    <label>Scene Director connection</label>
                    <select class="cl-select-fluid" data-mo-profile="directorProfileId"><option value="">The one the chat uses</option></select>
                </div>
                <div class="settings-row">
                    <label>Random Event trigger rule</label>
                    <select class="cl-select-fluid" data-mo-sel="eventTrigger">
                        <option value="doubles">Mythic 2e Doubles</option>
                        <option value="chaos_die">Chaos Die</option>
                    </select>
                    <span class="settings-hint">Doubles: a d100 of 11, 22 … 99 whose digit is at or under the Chaos Factor. Chaos Die: a 1d10 at or under the Chaos Factor on every Fate roll.</span>
                </div>
                <div class="settings-row">
                    <label>Reasoning effort (for analyzer & director)</label>
                    <select class="cl-select-fluid" data-mo-sel="reasoning">
                        <option value="off">Off (connection default)</option>
                        <option value="low">Low</option>
                        <option value="medium">Medium</option>
                        <option value="high">High</option>
                    </select>
                </div>
                <div class="settings-row">
                    <label>Default Chaos Factor (1-9)</label>
                    <div class="settings-input-group u-row"><input type="number" class="glass-input settings-input-sm" min="1" max="9" step="1" data-mo-num="defaultChaos" value="${esc(get('defaultChaos'))}"></div>
                </div>
                <div class="settings-row">
                    <label>Max Fate questions per turn</label>
                    <div class="settings-input-group u-row"><input type="number" class="glass-input settings-input-sm" min="1" max="6" step="1" data-mo-num="maxQuestions" value="${esc(get('maxQuestions'))}"></div>
                </div>
                <div class="settings-row">
                    <label>Max tokens (analyzer & director)</label>
                    <div class="settings-input-group u-row"><input type="number" class="glass-input settings-input-sm mo-wide" min="256" max="16000" step="128" data-mo-num="maxTokens" value="${esc(get('maxTokens'))}"></div>
                </div>
                <div class="settings-row">
                    <label>Prompt injection placement</label>
                    <select class="cl-select-fluid" data-mo-sel="placement">
                        <option value="at_depth">Inside conversation</option>
                        <option value="pre_history">Before conversation</option>
                        <option value="post_history">After conversation</option>
                        <option value="none">Macro only</option>
                    </select>
                    <span class="settings-hint">Applies to both the campaign state and the locked verdict. Macro only: place {{mythic_state}} / {{mythic_verdict}} in your preset yourself.</span>
                </div>
                <div class="settings-row">
                    <label>Depth (inside conversation)</label>
                    <div class="settings-input-group u-row"><input type="number" class="glass-input settings-input-sm" min="0" max="20" step="1" data-mo-num="depth" value="${esc(get('depth'))}"></div>
                </div>
                <div class="settings-row">
                    <label>Prompt block role</label>
                    <select class="cl-select-fluid" data-mo-sel="role">
                        <option value="system">System</option>
                        <option value="user">User</option>
                        <option value="assistant">Assistant</option>
                    </select>
                </div>
                <div class="settings-row">
                    <label>Custom narration rules (blank = built-in anti-softening rules)</label>
                    <textarea class="glass-input mo-json-box" rows="4" data-mo-txt="narrationRules" placeholder="Built-in Mythic Oracle narration rules"></textarea>
                </div>`;

            for (const chk of el.querySelectorAll('[data-mo-chk]')) {
                const k = chk.dataset.moChk;
                chk.checked = get(k) === true;
                chk.addEventListener('change', () => ctx.settings.set(k, chk.checked));
            }
            for (const sel of el.querySelectorAll('[data-mo-sel]')) {
                const k = sel.dataset.moSel;
                sel.value = get(k) || sel.options[0]?.value;
                sel.addEventListener('change', () => ctx.settings.set(k, sel.value));
                CoreAPI.initCustomSelect?.(sel);
            }
            for (const num of el.querySelectorAll('[data-mo-num]')) {
                const k = num.dataset.moNum;
                num.addEventListener('change', () => ctx.settings.set(k, Number(num.value)));
            }
            for (const txt of el.querySelectorAll('[data-mo-txt]')) {
                const k = txt.dataset.moTxt;
                txt.value = get(k) || '';
                txt.addEventListener('change', () => ctx.settings.set(k, txt.value));
            }
            for (const prof of el.querySelectorAll('[data-mo-profile]')) {
                const k = prof.dataset.moProfile;
                void ctx.ui.connectionSelect(prof, { key: k }).then(() => CoreAPI.initCustomSelect?.(prof));
            }
        });
    },

    dispose() {
        teardown();
        teardown = () => {};
    },
};
