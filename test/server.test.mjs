// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { migrations, register } from '../server/index.js';

const require = createRequire('D:/ProjectSigma-main/package.json');
const Database = require('better-sqlite3');

function makeHarness({ llmReply = '{}' } = {}) {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    // Minimal Sigma core tables needed for FK cascade testing
    db.exec(`
        CREATE TABLE characters (id TEXT PRIMARY KEY, name TEXT);
        CREATE TABLE chats (id TEXT PRIMARY KEY, char_id TEXT REFERENCES characters(id) ON DELETE CASCADE, name TEXT);
        CREATE TABLE chat_messages (
            chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
            seq INTEGER NOT NULL,
            is_user INTEGER NOT NULL,
            mes TEXT NOT NULL,
            PRIMARY KEY (chat_id, seq)
        );
    `);
    for (const m of migrations) {
        if (typeof m === 'string') db.exec(m); else m(db);
    }

    const routes = [];
    const router = {};
    for (const method of ['get', 'post', 'patch', 'put', 'delete']) {
        router[method] = (path, ...handlers) => routes.push({ method, path, handlers });
    }

    const blocks = new Map();
    const macros = new Map();
    const sources = new Map();
    const pipelines = new Map();
    const queryDoors = { projections: [], ruleFields: [], sortKeys: [] };
    const worldEntries = [];
    const eventListeners = [];
    const jobs = [];
    const reports = [];
    const settings = {
        enabledByDefault: false,
        autoAnalyze: true,
        autoSceneUpdate: true,
        eventTrigger: 'doubles',
        defaultChaos: 5,
        strictAntiBias: true,
        maxQuestions: 3,
        historyTurns: 10,
        placement: 'at_depth',
        depth: 0,
        role: 'system',
        defaultPreset: 'classic',
    };

    let llmReplyFn = typeof llmReply === 'function' ? llmReply : () => llmReply;
    let llmCalls = 0;

    const digest = (s) => {
        let h = 2166136261;
        for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
        return (h >>> 0).toString(16).padStart(8, '0');
    };

    const ctx = {
        manifest: { id: 'mythic-oracle', version: '0.1.0', settings },
        setting: (_db, k) => settings[k],
        requireChat: (req, res, next) => {
            const row = req.db.prepare('SELECT 1 FROM chats WHERE id = ?').get(req.params.chatId);
            if (!row) return res.status(404).json({ error: 'no such chat' });
            return next();
        },
        messages: { shown: (m) => m?.mes || '', digest },
        query: {
            projection: (s) => queryDoors.projections.push(s),
            ruleField: (s) => queryDoors.ruleFields.push(s),
            sortKey: (s) => queryDoors.sortKeys.push(s),
        },
        hooks: {
            add: (name, fn) => { pipelines.set(name, fn); return () => pipelines.delete(name); },
        },
        stores: {
            chats: {
                chatExists: (d, id) => !!d.prepare('SELECT 1 FROM chats WHERE id = ?').get(id),
                getChatRow: (d, id) => d.prepare('SELECT * FROM chats WHERE id = ?').get(id) || null,
                listChatsForChar: (d, charId) => d.prepare('SELECT * FROM chats WHERE char_id = ?').all(charId),
            },
            worldLinks: {
                ensureWorld: () => {},
                headWorldFor: () => null,
                applyWorldsFor: () => {},
            },
            worlds: {
                createWorldEntry: (_d, worldName, entry) => {
                    const rec = { worldName, uid: worldEntries.length + 1, ...entry };
                    worldEntries.push(rec);
                    return rec;
                },
            },
        },
        prompt: {
            addBlock: (spec) => { blocks.set(spec.id, spec); return () => blocks.delete(spec.id); },
            names: () => ({ charName: 'Lyra', userName: 'Hero' }),
            read: (d, chatId) => {
                const rows = d.prepare('SELECT seq, is_user, mes FROM chat_messages WHERE chat_id = ? ORDER BY seq ASC').all(chatId);
                return {
                    charName: 'Lyra',
                    userName: 'Hero',
                    history: rows.map(r => ({ id: r.seq, seq: r.seq, msg: { is_user: !!r.is_user, mes: r.mes } })),
                    expand: (t) => t,
                };
            },
            fence: (t) => '```\n' + t + '\n```',
        },
        macros: { add: (name, fn) => { macros.set(name, fn); return () => macros.delete(name); } },
        assistant: { addSource: (spec) => { sources.set(spec.id, spec); return () => sources.delete(spec.id); } },
        events: { on: (fn) => { eventListeners.push(fn); return () => {}; } },
        report: (d, rec) => {
            if (!d.inTransaction) throw new Error('ctx.report must be called inside db.transaction()');
            reports.push(rec);
        },
        jobs: {
            list: () => jobs,
            run: (d, spec) => {
                const job = { id: jobs.length + 1, key: spec.key, status: 'queued', promise: null };
                jobs.push(job);
                job.promise = Promise.resolve().then(async () => {
                    job.status = 'running';
                    await spec.run({ db: d, user: 'default', signal: new AbortController().signal, progress: () => {} });
                    job.status = 'done';
                });
                return { id: job.id };
            },
        },
        llm: {
            chat: async (_d, req) => {
                llmCalls++;
                return { content: await llmReplyFn(req), profileId: 'p1' };
            },
        },
    };

    register(router, ctx);

    async function invoke(method, urlPath, body = {}) {
        for (const r of routes) {
            if (r.method !== method) continue;
            const regex = new RegExp('^' + r.path.replace(/:([^/]+)/g, '(?<$1>[^/]+)') + '$');
            const m = urlPath.match(regex);
            if (!m) continue;
            const req = { db, params: m.groups || {}, body, query: {}, userHandle: 'default' };
            let statusCode = 200, payload = null, ended = false;
            const res = {
                status(c) { statusCode = c; return this; },
                json(p) { payload = p; ended = true; },
                send(p) { payload = p; ended = true; },
            };
            for (const h of r.handlers) {
                if (ended) break;
                await new Promise((resolve, reject) => {
                    let nextCalled = false;
                    const next = (err) => { nextCalled = true; if (err) reject(err); else resolve(); };
                    Promise.resolve(h(req, res, next)).then(() => { if (!nextCalled) resolve(); }, reject);
                });
            }
            return { status: statusCode, body: payload };
        }
        throw new Error(`No route matched ${method} ${urlPath}`);
    }

    return {
        db, invoke, blocks, macros, sources, pipelines, queryDoors, worldEntries, eventListeners, jobs, reports,
        setLlmReply: (fn) => { llmReplyFn = typeof fn === 'function' ? fn : () => fn; },
        getLlmCalls: () => llmCalls,
    };
}

test('Full Mythic Oracle v0.2.0 server lifecycle: state, fate, analyze cache, query doors, virtual lorebook, branch cloning, lore promotion, reroll/override, chat.export, FK cascade', async () => {
    const h = makeHarness();
    h.db.prepare('INSERT INTO characters (id, name) VALUES (?, ?)').run('char1', 'Lyra');
    h.db.prepare('INSERT INTO chats (id, char_id, name) VALUES (?, ?, ?)').run('c1', 'char1', 'Tavern');
    h.db.prepare('INSERT INTO chat_messages (chat_id, seq, is_user, mes) VALUES (?, ?, ?, ?)').run('c1', 0, 0, 'A storm rages outside the tavern.');

    // 1. Enable chat & update chaos
    const p = await h.invoke('patch', '/chats/c1', { enabled: true, chaos: 6, sceneSummary: 'Stormy tavern night' });
    assert.equal(p.status, 200);
    assert.equal(p.body.state.enabled, true);
    assert.equal(p.body.state.chaos, 6);

    // 2. Manual Fate Roll attaches to pending -> verdict block & macro reflect it
    const f = await h.invoke('post', '/chats/c1/fate', { question: 'Is the innkeeper armed?', odds: 'Likely', attachToNext: true });
    assert.equal(f.status, 200);
    assert.ok(['Yes', 'No', 'Exceptional Yes', 'Exceptional No'].includes(f.body.roll.outcome));

    const stateBlock = h.blocks.get('state').text({ db: h.db, chatId: 'c1' });
    assert.match(stateBlock.text, /Chaos Factor: 6\/9/);
    const verdictBlock = h.blocks.get('verdict').text({ db: h.db, chatId: 'c1' });
    assert.match(verdictBlock.text, /Is the innkeeper armed\?/);
    assert.equal(h.macros.get('mythic_chaos')({ db: h.db, chatId: 'c1' }), '6');
    assert.match(h.sources.get('state').read({ db: h.db, chatId: 'c1' }), /Stormy tavern night/);

    // 3. Before-send analyzer calls LLM once and caches by message digest
    h.setLlmReply(JSON.stringify({
        justification: 'Sneaking past the guard is risky.',
        questions: [{ question: 'Does the guard spot Hero?', odds: '50/50', justification: 'Dim light' }],
    }));
    const a1 = await h.invoke('post', '/chats/c1/analyze', { text: 'I slip quietly behind the bar.' });
    assert.equal(a1.status, 200);
    assert.equal(a1.body.cached, false);
    assert.equal(a1.body.turn.rolls.length, 1);
    assert.equal(h.getLlmCalls(), 1);

    const a2 = await h.invoke('post', '/chats/c1/analyze', { text: 'I slip quietly behind the bar.' });
    assert.equal(a2.body.cached, true);
    assert.equal(h.getLlmCalls(), 1);

    // 4. Simulate user message saved (seq 1) + assistant reply saved (seq 2) -> links turn & triggers Scene Director job
    h.db.prepare('INSERT INTO chat_messages (chat_id, seq, is_user, mes) VALUES (?, ?, ?, ?)').run('c1', 1, 1, 'I slip quietly behind the bar.');
    h.eventListeners[0]([{ entity: 'message', op: 'created', chatId: 'c1', ids: [1] }], { db: h.db });

    h.setLlmReply(JSON.stringify({
        scene_outcome: 'chaotic',
        scene_summary: 'The tavern erupts into a brawl.',
        add_characters: [{ name: 'Bram the Guard', type: 'Rival', notes: 'Suspicious' }],
        add_threads: ['Escape the city watch'],
        resolve_threads: [],
        justification: 'Cover blown.',
    }));
    h.db.prepare('INSERT INTO chat_messages (chat_id, seq, is_user, mes) VALUES (?, ?, ?, ?)').run('c1', 2, 0, 'Bram grabs your shoulder!');
    h.eventListeners[0]([{ entity: 'message', op: 'created', chatId: 'c1', ids: [2] }], { db: h.db });

    assert.equal(h.jobs.length, 1);
    await h.jobs[0].promise;

    const after = await h.invoke('get', '/chats/c1');
    assert.equal(after.body.state.chaos, 7); // 6 -> 7 (chaotic)
    assert.ok(after.body.state.characters.some(c => c.name === 'Bram the Guard' && c.une?.modifier));
    assert.ok(after.body.state.threads.some(t => t.title === 'Escape the city watch'));
    assert.equal(after.body.state.pending, null); // pending cleared after reply

    // 5. Time-travel inspection at seq 1 returns the linked turn + snapshot
    const at1 = await h.invoke('get', '/chats/c1/messages/1');
    assert.equal(at1.status, 200);
    assert.equal(at1.body.turn.rolls.length, 1);
    assert.ok(at1.body.snapshot?.state);

    // 6. Library query doors & character summary rollup
    assert.equal(h.queryDoors.projections.length, 3);
    assert.equal(h.queryDoors.ruleFields.length, 3);
    assert.equal(h.queryDoors.sortKeys.length, 2);
    const summaryRow = h.db.prepare('SELECT * FROM x_mythic_oracle_char_summary WHERE char_id = ?').get('char1');
    assert.equal(summaryRow.active_campaigns, 1);
    assert.equal(summaryRow.max_chaos, 7);

    // 7. Virtual Lorebook (lore.candidates) & Chat Export (chat.export)
    const loreBooks = h.pipelines.get('lore.candidates')([], { db: h.db, chatId: 'c1' });
    assert.equal(loreBooks.length, 1);
    assert.equal(loreBooks[0].name, 'ext:mythic-oracle:cast');
    assert.ok(Object.values(loreBooks[0].data.entries).some(e => e.comment.includes('Bram the Guard')));

    const exported = h.pipelines.get('chat.export')([{ user_name: 'Hero' }, { mes: 'Hi' }], { db: h.db, chatId: 'c1' });
    assert.equal(exported[0].mythic_oracle.state.chaos, 7);

    // 8. Promote UNE NPC to real Sigma Lorebook + Atlas + Character Campaigns
    const bram = after.body.state.characters.find(c => c.name === 'Bram the Guard');
    const prom = await h.invoke('post', `/chats/c1/une/${bram.id}/promote`, {});
    assert.equal(prom.status, 200);
    assert.equal(h.worldEntries.length, 1);
    const atlas = await h.invoke('get', '/atlas');
    assert.equal(atlas.body.campaigns.length, 1);
    assert.ok(atlas.body.codex.some(c => c.name === 'Bram the Guard'));
    const charCamps = await h.invoke('get', '/characters/char1/campaigns');
    assert.equal(charCamps.body.campaigns.length, 1);

    // 9. Live Fate Reroll & Outcome Override on saved turn
    const turnId = at1.body.turn.id;
    const rerolled = await h.invoke('post', `/chats/c1/turns/${turnId}/rolls/0/reroll`, {});
    assert.equal(rerolled.status, 200);
    const ovr = await h.invoke('patch', `/chats/c1/turns/${turnId}/rolls/0/override`, { outcome: 'Exceptional No' });
    assert.equal(ovr.status, 200);
    assert.equal(ovr.body.roll.outcome, 'Exceptional No');

    // 10. Branch-aware timeline cloning from seq 1 (where Chaos was 6, before seq 2's Director bumped it to 7!)
    h.db.prepare('INSERT INTO chats (id, char_id, name) VALUES (?, ?, ?)').run('c2', 'char1', 'Tavern Branch');
    h.eventListeners[0]([{ entity: 'chat', op: 'created', ids: ['c2'], branchOf: { chatId: 'c1', seq: 1, messageId: 1 } }], { db: h.db });
    const branched = await h.invoke('get', '/chats/c2');
    assert.equal(branched.body.state.enabled, true);
    assert.equal(branched.body.state.chaos, 6); // inherited exact snapshot at seq 1!
    assert.equal(branched.body.turns.length, 1);
    h.db.prepare('DELETE FROM chats WHERE id = ?').run('c2');

    // 11. Custom preset CRUD
    const created = await h.invoke('post', '/presets', { name: 'Wasteland', description: 'Post-apoc', data: {} });
    assert.equal(created.status, 201);
    const del = await h.invoke('delete', `/presets/${created.body.id}`);
    assert.equal(del.status, 200);

    // 12. FK Cascade: deleting message seq 2 deletes its snapshot; deleting chat cleans up all rows
    h.db.prepare('DELETE FROM chat_messages WHERE chat_id = ? AND seq = ?').run('c1', 2);
    const snap2 = h.db.prepare('SELECT * FROM x_mythic_oracle_snapshots WHERE chat_id = ? AND seq = 2').all('c1');
    assert.equal(snap2.length, 0);

    h.db.prepare('DELETE FROM chats WHERE id = ?').run('c1');
    h.eventListeners[0]([{ entity: 'chat', op: 'deleted', ids: ['c1'], charId: 'char1' }], { db: h.db });
    assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM x_mythic_oracle_chats').get().n, 0);
    assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM x_mythic_oracle_turns').get().n, 0);
    assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM x_mythic_oracle_log').get().n, 0);
    assert.equal(h.db.prepare('SELECT active_campaigns FROM x_mythic_oracle_char_summary WHERE char_id = ?').get('char1')?.active_campaigns ?? 0, 0);
});
