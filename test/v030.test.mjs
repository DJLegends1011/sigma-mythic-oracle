// SPDX-License-Identifier: AGPL-3.0-only
// v0.3.0 regressions: swipe/regenerate sync, reply.final softening audit + strict retry, past-turn reroll,
// branch cloning without unsent turns, verdict placement, full preset editor routes, lore twist for an entry, bounds.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeHarness } from './harness.mjs';
import { detectSoftening } from '../shared/softening.js';
import { validatePreset, focusCoverageGaps, mergeFateChart } from '../shared/engine.js';
import { DEFAULT_FATE_CHART } from '../shared/tables.js';
import { parseList, focusGaps, focusOverlaps, draftFromPreset, payloadFromDraft } from '../client/preset-draft.js';

function seedChat(h, { chaos = 5 } = {}) {
    h.db.prepare('INSERT INTO characters (id, name) VALUES (?, ?)').run('char1', 'Lyra');
    h.db.prepare('INSERT INTO chats (id, char_id, name) VALUES (?, ?, ?)').run('c1', 'char1', 'Tavern');
    h.db.prepare('INSERT INTO chat_messages (chat_id, seq, is_user, mes) VALUES (?, ?, ?, ?)').run('c1', 0, 0, 'The tavern is quiet.');
    return h.invoke('patch', '/chats/c1', { enabled: true, chaos });
}

const addMsg = (h, seq, isUser, mes) => {
    h.db.prepare('INSERT INTO chat_messages (chat_id, seq, is_user, mes) VALUES (?, ?, ?, ?)').run('c1', seq, isUser ? 1 : 0, mes);
    h.eventListeners[0]([{ entity: 'message', op: 'created', chatId: 'c1', ids: [seq] }], { db: h.db });
};
const setText = (h, seq, mes) => h.db.prepare('UPDATE chat_messages SET mes = ? WHERE chat_id = ? AND seq = ?').run(mes, 'c1', seq);
const director = (outcome) => JSON.stringify({ scene_outcome: outcome, scene_summary: `after ${outcome}`, add_characters: [], add_threads: [], resolve_threads: [], justification: 'x' });
const lastJob = async (h) => { await h.jobs[h.jobs.length - 1].promise; };
const chaosOf = async (h) => (await h.invoke('get', '/chats/c1')).body.state.chaos;

test('swipe sync: a new alternate starts from the state before the reply and gets its own Director pass; swiping back restores', async () => {
    const h = makeHarness();
    await seedChat(h, { chaos: 5 });
    addMsg(h, 1, true, 'I kick the door.');
    h.setLlmReply(director('chaotic'));
    addMsg(h, 2, false, 'Reply A: the door holds and guards come running.');
    await lastJob(h);
    assert.equal(await chaosOf(h), 6, 'Director on reply A: 5 -> 6');

    // Generate alternate B (core rewrites the shown text of seq 2)
    setText(h, 2, 'Reply B: the door bursts open quietly.');
    h.setLlmReply(director('player_in_control'));
    const s1 = await h.invoke('post', '/chats/c1/swipe-sync', { seq: 2 });
    assert.equal(s1.body.synced, true);
    assert.equal(s1.body.restored, 'before-reply');
    assert.equal(s1.body.state.chaos, 5, 'new alternate starts from the state before the reply');
    assert.equal(s1.body.directorQueued, true);
    await lastJob(h);
    assert.equal(await chaosOf(h), 4, 'Director on reply B: 5 -> 4');

    // Swipe back to A: A's own post-Director snapshot comes back, no new Director pass
    setText(h, 2, 'Reply A: the door holds and guards come running.');
    const jobsBefore = h.jobs.length;
    const s2 = await h.invoke('post', '/chats/c1/swipe-sync', { seq: 2 });
    assert.equal(s2.body.restored, 'alternate');
    assert.equal(s2.body.directorQueued, false);
    assert.equal(h.jobs.length, jobsBefore);
    assert.equal(await chaosOf(h), 6);

    // And forward to B again
    setText(h, 2, 'Reply B: the door bursts open quietly.');
    await h.invoke('post', '/chats/c1/swipe-sync', { seq: 2 });
    assert.equal(await chaosOf(h), 4);

    // Only the newest reply syncs
    const s3 = await h.invoke('post', '/chats/c1/swipe-sync', { seq: 1 });
    assert.equal(s3.body.synced, false);
});

test('swipe sync works on a chat\'s first reply, where no earlier message has a snapshot', async () => {
    const h = makeHarness();
    await seedChat(h, { chaos: 5 });
    h.setLlmReply(director('chaotic'));
    addMsg(h, 1, false, 'First reply A');
    await lastJob(h);
    assert.equal(await chaosOf(h), 6);
    setText(h, 1, 'First reply B');
    h.setLlmReply(director('steady'));
    const r = await h.invoke('post', '/chats/c1/swipe-sync', { seq: 1 });
    assert.equal(r.body.synced, true, JSON.stringify(r.body));
    assert.equal(r.body.state.chaos, 5, 'baseline is the state before reply 1, not reply A\'s result');
    // the time-travel view at seq 1 never shows the internal baseline row over the reply's own snapshot
    await lastJob(h);
    const at = await h.invoke('get', '/chats/c1/messages/1');
    assert.notEqual(at.body.snapshot, null);
});

test('a Director pass never applies twice to a reply: queued-behind pass after swipe-back, and in-flight pass after away-and-back', async () => {
    const h = makeHarness();
    await seedChat(h, { chaos: 5 });
    addMsg(h, 1, true, 'I pick the lock.');
    h.setLlmReply(director('chaotic'));
    addMsg(h, 2, false, 'Reply A');
    await lastJob(h);
    assert.equal(await chaosOf(h), 6, 'A directed once: 5 -> 6');

    // (b) B's pass is queued behind another job; the reader swipes back to A before it starts
    setText(h, 2, 'Reply B');
    h.holdJobs();
    await h.invoke('post', '/chats/c1/swipe-sync', { seq: 2 });
    assert.equal(await chaosOf(h), 5, 'B starts from the baseline');
    setText(h, 2, 'Reply A');
    await h.invoke('post', '/chats/c1/swipe-sync', { seq: 2 });
    assert.equal(await chaosOf(h), 6, 'A restored');
    h.releaseJobs();
    await Promise.all(h.jobs.map(j => j.promise));
    assert.equal(await chaosOf(h), 6, 'the queued pass now reads A, which is already directed: no second +1');

    // (a) a pass for a fresh reply C is in flight; the reader swipes to A and back to C meanwhile
    setText(h, 2, 'Reply C');
    let swipedDuringCall = false;
    h.setLlmReply(async () => {
        if (swipedDuringCall) return director('chaotic');
        swipedDuringCall = true;
        setText(h, 2, 'Reply A');
        await h.invoke('post', '/chats/c1/swipe-sync', { seq: 2 });
        setText(h, 2, 'Reply C');
        await h.invoke('post', '/chats/c1/swipe-sync', { seq: 2 });
        return director('chaotic');
    });
    await h.invoke('post', '/chats/c1/swipe-sync', { seq: 2 });
    await Promise.all(h.jobs.map(j => j.promise));
    await Promise.all(h.jobs.map(j => j.promise));
    assert.equal(await chaosOf(h), 6, 'C applied exactly once from its baseline of 5');

    // Update Scene (force) still re-runs on a directed reply
    h.setLlmReply(director('chaotic'));
    await h.invoke('post', '/chats/c1/director', {});
    await lastJob(h);
    assert.equal(await chaosOf(h), 7);
});

test('snapshots per message are capped; the baseline row survives', async () => {
    const h = makeHarness();
    await seedChat(h);
    h.settings.autoSceneUpdate = false;
    addMsg(h, 1, false, 'Alt 0');
    for (let i = 1; i <= 20; i++) {
        setText(h, 1, `Alt ${i}`);
        await h.invoke('post', '/chats/c1/swipe-sync', { seq: 1 });
    }
    const rows = h.db.prepare("SELECT digest FROM x_mythic_oracle_snapshots WHERE chat_id = 'c1' AND seq = 1").all().map(r => r.digest);
    assert.equal(rows.filter(d => d !== '@before').length, 12);
    assert.ok(rows.includes('@before'));
});

test('Director pass that read a reply the reader swiped away from does not write over the live state', async () => {
    const h = makeHarness();
    await seedChat(h, { chaos: 5 });
    addMsg(h, 1, true, 'I sneak in.');
    // While the model "thinks", the reader generates another alternate
    h.setLlmReply(() => { setText(h, 2, 'Reply B'); return director('chaotic'); });
    addMsg(h, 2, false, 'Reply A');
    await lastJob(h);
    assert.equal(await chaosOf(h), 5, 'stale pass must not bump chaos');
    const directed = h.db.prepare("SELECT state FROM x_mythic_oracle_snapshots WHERE chat_id = 'c1' AND seq = 2").all()
        .map(r => JSON.parse(r.state)).filter(s => s.directed === true);
    assert.equal(directed.length, 0);
});

test('reply.final flags a softened No, never rewrites the reply, and strict retry reaches the verdict block', async () => {
    const h = makeHarness();
    await seedChat(h);
    h.setLlmReply(JSON.stringify({ justification: 'risky', questions: [{ question: 'Does the lock give?', odds: '50/50' }] }));
    await h.invoke('post', '/chats/c1/analyze', { text: 'I pick the lock.' });
    addMsg(h, 1, true, 'I pick the lock.');
    const turn = (await h.invoke('get', '/chats/c1')).body.turns[0];
    await h.invoke('patch', `/chats/c1/turns/${turn.id}/rolls/0/override`, { outcome: 'No' });

    const hook = h.pipelines.get('reply.final');
    const info = { db: h.db, chatId: 'c1', surface: 'chat', mode: 'append', interrupted: null };
    assert.equal(hook('The pick snaps. Luckily, the door was never locked.', info), undefined, 'reply text is never changed');
    let t = (await h.invoke('get', '/chats/c1')).body.turns[0];
    assert.equal(t.audit.softened, true);
    assert.deepEqual(t.audit.hits, ['luckily']);
    assert.ok(h.reports.some(r => r.fields.includes('mythic-oracle.audit') && r.fields.includes('mythic-oracle.log')));
    assert.ok((await h.invoke('get', '/chats/c1')).body.log.some(l => l.kind === 'audit'));

    // Strict retry adds the rule to the verdict block
    assert.doesNotMatch(h.blocks.get('verdict').text({ db: h.db, chatId: 'c1' }).text, /STRICT RETRY/);
    await h.invoke('post', `/chats/c1/turns/${turn.id}/strict`, { on: true });
    assert.match(h.blocks.get('verdict').text({ db: h.db, chatId: 'c1' }).text, /STRICT RETRY/);

    // A clean regenerate clears the flag
    hook('The pick snaps. The lock does not move, and footsteps approach.', { ...info, mode: 'regenerate' });
    t = (await h.invoke('get', '/chats/c1')).body.turns[0];
    assert.equal(t.audit.softened, false);

    // continue / interrupted / other surfaces / setting off are ignored
    const before = JSON.stringify(t.audit);
    hook('Luckily...', { ...info, mode: 'continue' });
    hook('Luckily...', { ...info, interrupted: 'stopped' });
    hook('Luckily...', { db: h.db, chatId: 'c1', surface: 'assistant', sessionId: 's', interrupted: null });
    h.settings.softeningCheck = false;
    hook('Luckily...', info);
    assert.equal(JSON.stringify((await h.invoke('get', '/chats/c1')).body.turns[0].audit), before);
});

test('rerolling a past turn leaves the live campaign alone; the newest turn still applies', async () => {
    const h = makeHarness();
    await seedChat(h);
    h.settings.autoSceneUpdate = false;
    h.setLlmReply(JSON.stringify({ justification: '', questions: [{ question: 'Q1?', odds: '50/50' }] }));
    await h.invoke('post', '/chats/c1/analyze', { text: 'First move.' });
    addMsg(h, 1, true, 'First move.');
    addMsg(h, 2, false, 'Reply one.');
    h.setLlmReply(JSON.stringify({ justification: '', questions: [{ question: 'Q2?', odds: '50/50' }] }));
    await h.invoke('post', '/chats/c1/analyze', { text: 'Second move.' });
    addMsg(h, 3, true, 'Second move.');
    const turns = (await h.invoke('get', '/chats/c1')).body.turns;
    const past = turns.find(t => t.seq === 1);
    const latest = turns.find(t => t.seq === 3);
    assert.equal((await h.invoke('post', `/chats/c1/turns/${past.id}/rolls/0/reroll`, {})).body.appliedToLive, false);
    assert.equal((await h.invoke('post', `/chats/c1/turns/${latest.id}/rolls/0/reroll`, {})).body.appliedToLive, true);
});

test('branch cloning copies only turns linked to kept messages, not unsent analyses', async () => {
    const h = makeHarness();
    await seedChat(h);
    h.settings.autoSceneUpdate = false;
    h.setLlmReply(JSON.stringify({ justification: '', questions: [{ question: 'Sent?', odds: '50/50' }] }));
    await h.invoke('post', '/chats/c1/analyze', { text: 'Sent message.' });
    addMsg(h, 1, true, 'Sent message.');
    h.setLlmReply(JSON.stringify({ justification: '', questions: [{ question: 'Never sent?', odds: '50/50' }] }));
    await h.invoke('post', '/chats/c1/analyze', { text: 'Analyzed, then the send failed.' });
    h.db.prepare('INSERT INTO chats (id, char_id, name) VALUES (?, ?, ?)').run('c2', 'char1', 'Branch');
    h.eventListeners[0]([{ entity: 'chat', op: 'created', ids: ['c2'], branchOf: { chatId: 'c1', seq: 1, messageId: 1 } }], { db: h.db });
    const branched = (await h.invoke('get', '/chats/c2')).body.turns;
    assert.equal(branched.length, 1);
    assert.equal(branched[0].rolls[0].question, 'Sent?');
});

test('verdict block follows the placement setting like the state block', async () => {
    const h = makeHarness();
    await seedChat(h);
    await h.invoke('post', '/chats/c1/fate', { question: 'Is it raining?', odds: '50/50' });
    h.settings.placement = 'pre_history';
    h.settings.depth = 4;
    const v = h.blocks.get('verdict').text({ db: h.db, chatId: 'c1' });
    const s = h.blocks.get('state').text({ db: h.db, chatId: 'c1' });
    assert.equal(v.position, 'pre_history');
    assert.equal(v.position, s.position);
    h.settings.placement = 'at_depth';
    assert.equal(h.blocks.get('verdict').text({ db: h.db, chatId: 'c1' }).depth, 4);
    h.settings.placement = 'none';
    assert.equal(h.blocks.get('verdict').text({ db: h.db, chatId: 'c1' }), '');
});

test('preset editor routes: full built-in tables, edit-in-place, read-only built-ins, validation names the bad cell', async () => {
    const h = makeHarness();
    const classic = (await h.invoke('get', '/presets/classic')).body.preset;
    assert.equal(classic.builtIn, true);
    assert.equal(Object.keys(classic.data.fateChart).length, 9);
    assert.ok(classic.data.eventGeneration.focuses.length >= 5);

    // Round-trip the editor's payload from a built-in: no warnings, every table kept
    const draft = draftFromPreset(classic);
    assert.equal(draft.id, null, 'built-ins open as a copy');
    draft.data.fateChart['5']['50/50'].chance = 42;
    draft.data.eventGeneration.actions = ['Plunder', 'Mutiny'];
    const created = await h.invoke('post', '/presets', payloadFromDraft(draft));
    assert.equal(created.status, 201);
    assert.deepEqual(created.body.warnings, []);
    const stored = (await h.invoke('get', `/presets/${created.body.id}`)).body.preset;
    assert.equal(stored.data.fateChart['5']['50/50'].chance, 42);
    assert.deepEqual(stored.data.eventGeneration.actions, ['Plunder', 'Mutiny']);

    // Edit in place
    const d2 = draftFromPreset(stored);
    assert.equal(d2.id, created.body.id);
    d2.name = 'Pirates';
    d2.data.eventGeneration.focuses = [{ min: 1, max: 50, focus: 'Storm' }, { min: 51, max: 90, focus: 'Mutiny', action: 'random_npc' }];
    const put = await h.invoke('put', `/presets/${d2.id}`, payloadFromDraft(d2));
    assert.equal(put.status, 200);
    assert.match(put.body.warnings[0], /91-100/);
    assert.equal((await h.invoke('get', '/presets')).body.presets.find(p => p.id === d2.id).name, 'Pirates');

    assert.equal((await h.invoke('put', '/presets/classic', payloadFromDraft(d2))).status, 400);
    const badCell = await h.invoke('post', '/presets', { name: 'Bad', data: { fateChart: { 5: { '50/50': { chance: 'x', exceptional_yes: 1, exceptional_no: 2 } } } } });
    assert.equal(badCell.status, 400);
    assert.match(badCell.body.error, /5\/50\/50/);
    const badRange = await h.invoke('post', '/presets', { name: 'Bad', data: { eventGeneration: { focuses: [{ min: 0, max: 120, focus: 'X' }] } } });
    assert.equal(badRange.status, 400);
    const badExpr = await h.invoke('post', '/presets', { name: 'Bad', data: { eventGeneration: { focuses: [{ min: 1, max: 100, focus: 'X', action: 'new_npc and (' }] } } });
    assert.equal(badExpr.status, 400);
});

test('lore twist is aimed at the entry and can be queued into the next reply', async () => {
    const h = makeHarness();
    await seedChat(h);
    const r = await h.invoke('post', '/lore/twist', {
        entry: { comment: 'The Drowned Bell', key: ['bell'], content: 'A bell that rings under the harbor at low tide.' },
        chatId: 'c1',
        attach: true,
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.event.threads[0], 'The Drowned Bell');
    assert.match(r.body.event.lore, /rings under the harbor/);
    assert.equal(r.body.queued, true);
    const verdict = h.blocks.get('verdict').text({ db: h.db, chatId: 'c1' }).text;
    assert.match(verdict, /Twist on this lore: The Drowned Bell/);
    assert.equal((await h.invoke('post', '/lore/twist', { entry: {}, chatId: 'nope', attach: true })).status, 404);
});

test('bounds: page-supplied question and analyzer text are capped', async () => {
    const h = makeHarness();
    await seedChat(h);
    const f = await h.invoke('post', '/chats/c1/fate', { question: 'Q'.repeat(5000), odds: '50/50' });
    assert.equal(f.body.roll.question.length, 300);
    let seen = '';
    h.setLlmReply((req) => { seen = req.messages[1].content; return '{"questions":[]}'; });
    await h.invoke('post', '/chats/c1/analyze', { text: 'x'.repeat(50000) });
    assert.ok(seen.length < 20000, `analyzer prompt carried ${seen.length} chars`);
});

test('softening detector: rescue phrasing after a No only; plain failures pass', () => {
    const no = [{ question: 'Q', outcome: 'No' }];
    assert.equal(detectSoftening('Fortunately the guard looks away.', no).softened, true);
    assert.equal(detectSoftening('He somehow manages to climb out.', no).softened, true);
    assert.equal(detectSoftening('The rope snaps, but she grabs nothing and falls.', no).softened, false);
    assert.equal(detectSoftening('Luckily it works.', [{ question: 'Q', outcome: 'Yes' }]).checked, false);
    assert.equal(detectSoftening('Luckily it works.', [{ question: 'Q', outcome: 'Exceptional No' }]).softened, true);
});

test('preset helpers: coverage gaps, overlaps, list parsing, partial fate chart merge', () => {
    assert.deepEqual(focusGaps([{ min: 1, max: 10 }, { min: 15, max: 100 }]), ['11-14']);
    assert.deepEqual(focusCoverageGaps([{ min: 1, max: 10 }, { min: 15, max: 99 }]), ['11-14', '100']);
    assert.deepEqual(focusOverlaps([{ min: 1, max: 10 }, { min: 9, max: 100 }]), [9, 10]);
    assert.deepEqual(parseList('a\nb, c\n\na'), ['a', 'b', 'c']);
    const merged = mergeFateChart({ 3: { 'Likely': { chance: 1, exceptional_yes: 0, exceptional_no: 0 } } });
    assert.equal(merged['3']['Likely'].chance, 1);
    assert.deepEqual(merged['9']['50/50'], DEFAULT_FATE_CHART['9']['50/50']);
    const v = validatePreset({ name: 'Lists', data: { une: { moods: [' calm ', 'calm', '', 'x'.repeat(200)] } } });
    assert.equal(v.ok, true);
    assert.deepEqual(v.preset.data.une.moods, ['calm', 'x'.repeat(80)]);
});
