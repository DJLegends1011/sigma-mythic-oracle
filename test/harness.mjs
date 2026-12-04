// SPDX-License-Identifier: AGPL-3.0-only
// Mock Sigma ServerContext for the server-half tests (real better-sqlite3, ctx.report enforces a transaction).
import { createRequire } from 'node:module';
import { migrations, register } from '../server/index.js';

const require = createRequire('D:/ProjectSigma-main/package.json');
const Database = require('better-sqlite3');

export function makeHarness({ llmReply = '{}' } = {}) {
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
    // holdJobs() parks new jobs until releaseJobs(), like Sigma's lane queuing a job behind a running one
    let hold = null;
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
        softeningCheck: true,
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
                const gate = hold?.promise;
                job.promise = Promise.resolve(gate).then(async () => {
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
        db, invoke, blocks, macros, sources, pipelines, queryDoors, worldEntries, eventListeners, jobs, reports, settings,
        setLlmReply: (fn) => { llmReplyFn = typeof fn === 'function' ? fn : () => fn; },
        holdJobs: () => { let release; hold = { promise: new Promise(r => { release = r; }), release }; },
        releaseJobs: () => { const h = hold; hold = null; h?.release(); },
        getLlmCalls: () => llmCalls,
    };
}
