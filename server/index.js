// SPDX-License-Identifier: AGPL-3.0-only
// Mythic Oracle — Server half for Project Σ (API 2.12+).
// Provides SQLite persistence with FK cascade, real crypto d100 Fate/Chaos/UNE engine,
// prompt blocks, custom macros, OOC Assistant context source, and background Scene Director jobs.
import crypto from 'node:crypto';
import { BUILTIN_PRESETS } from '../shared/tables.js';
import {
    clampChaos, resolvePresetData, validatePreset, rollFateQuestion,
    generateUneNpc, rollMeaning, generateRandomEvent, rollSceneCheck, getBuiltinPreset,
} from '../shared/engine.js';
import {
    buildAnalyzerMessages, parseAnalyzerOutput, buildInitSceneMessages,
    buildDirectorMessages, parseDirectorOutput, formatStateBlock, formatVerdictBlock, extractJson,
    cleanCharacterList, cleanProfile, buildProfileMessages, characterLine, profileLoreLines,
} from '../shared/prompts.js';
import { detectSoftening } from '../shared/softening.js';

const LOG_MAX = 250;
const TURNS_MAX = 150;
// Bounds on text any page code can send straight to a route (sigma-ext-ui: commands get the route's checks)
const MAX_PLAYER_TEXT = 8000;
const MAX_QUESTION = 300;
const MAX_LORE_TEXT = 600;
// Snapshot key holding the campaign as it stood before the reply at that seq (the start of every alternate)
const BEFORE_REPLY = '@before';
// Alternates of one message whose campaign snapshot is kept (older swipes fall back to the baseline + a new Director pass)
const SNAPSHOTS_PER_SEQ = 12;
const PLACEMENTS = ['pre_history', 'post_history', 'at_depth', 'none'];
const ROLES = ['system', 'user', 'assistant'];
const EFFORTS = ['low', 'medium', 'high'];
const VALID_OUTCOMES = ['Exceptional Yes', 'Yes', 'No', 'Exceptional No'];

function keywordsFromText(text) {
    const raw = String(text || '').trim();
    if (!raw) return [];
    const keys = [raw];
    const words = raw.split(/[^a-zA-Z0-9'-]+/).filter(w => w.length >= 4);
    for (const w of words.slice(0, 4)) {
        if (!keys.some(k => k.toLowerCase() === w.toLowerCase())) keys.push(w);
    }
    return keys;
}

const clampInt = (v, lo, hi, dflt) => {
    const n = Number.parseInt(v, 10);
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
};
const safeJson = (s, fallback) => { try { return JSON.parse(s); } catch { return fallback; } };
const cryptoRng = () => crypto.randomBytes(4).readUInt32BE(0) / 0x100000000;

// Append-only migrations; FK cascade keeps message snapshots synced on delete/renumber.
export const migrations = [
    `CREATE TABLE x_mythic_oracle_chats (
        chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
        enabled INTEGER NOT NULL DEFAULT 0,
        preset_id TEXT NOT NULL DEFAULT 'classic',
        chaos INTEGER NOT NULL DEFAULT 5,
        scene_number INTEGER NOT NULL DEFAULT 1,
        scene_summary TEXT NOT NULL DEFAULT '',
        characters TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(characters)),
        threads TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(threads)),
        pending TEXT CHECK (pending IS NULL OR json_valid(pending)),
        updated_at INTEGER NOT NULL
    );
    CREATE TABLE x_mythic_oracle_turns (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        msg_digest TEXT NOT NULL,
        seq INTEGER,
        data TEXT NOT NULL CHECK (json_valid(data)),
        created_at INTEGER NOT NULL
    );
    CREATE INDEX x_mythic_oracle_turns_lookup ON x_mythic_oracle_turns(chat_id, msg_digest);
    CREATE INDEX x_mythic_oracle_turns_seq ON x_mythic_oracle_turns(chat_id, seq);
    CREATE TABLE x_mythic_oracle_snapshots (
        chat_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        digest TEXT NOT NULL,
        state TEXT NOT NULL CHECK (json_valid(state)),
        created_at INTEGER NOT NULL,
        PRIMARY KEY (chat_id, seq, digest),
        FOREIGN KEY (chat_id, seq) REFERENCES chat_messages(chat_id, seq) ON DELETE CASCADE ON UPDATE CASCADE
    ) WITHOUT ROWID;
    CREATE INDEX x_mythic_oracle_snapshots_walk ON x_mythic_oracle_snapshots(chat_id, seq);
    CREATE TABLE x_mythic_oracle_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        seq INTEGER,
        kind TEXT NOT NULL,
        entry TEXT NOT NULL CHECK (json_valid(entry)),
        at INTEGER NOT NULL
    );
    CREATE INDEX x_mythic_oracle_log_chat ON x_mythic_oracle_log(chat_id, id);
    CREATE TABLE x_mythic_oracle_presets (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        data TEXT NOT NULL CHECK (json_valid(data)),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
    );`,
    // Migration 2: per-character campaign rollup powering ctx.query doors & library card badges
    `CREATE TABLE x_mythic_oracle_char_summary (
        char_id TEXT PRIMARY KEY REFERENCES characters(id) ON DELETE CASCADE,
        active_campaigns INTEGER NOT NULL DEFAULT 0,
        max_chaos INTEGER NOT NULL DEFAULT 0,
        total_npcs INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
    );`,
    // Migration 3: indexes required by Sigma ext-query proveDoor (no table scans)
    `CREATE INDEX x_mythic_oracle_char_summary_chaos ON x_mythic_oracle_char_summary(max_chaos);
    CREATE INDEX x_mythic_oracle_char_summary_campaigns ON x_mythic_oracle_char_summary(active_campaigns);
    CREATE INDEX x_mythic_oracle_char_summary_npcs ON x_mythic_oracle_char_summary(total_npcs);`,
];

export function register(router, ctx) {
    const ID = ctx.manifest.id;
    const setting = (db, k) => ctx.setting(db, k);
    const triggerMode = (db) => (setting(db, 'eventTrigger') === 'chaos_die' ? 'chaos_die' : 'doubles');
    const { shown: shownText, digest: digestOf } = ctx.messages;

    const reportChat = (db, chatId, fields = ['state']) => {
        ctx.report(db, { entity: 'chat', op: 'updated', ids: [chatId], fields: fields.map(f => `${ID}.${f}`) });
    };

    // ---- Library Query Doors (projections, advanced filter rules, sort keys)
    if (ctx.query) {
        ctx.query.projection({ key: 'chaos', table: 'x_mythic_oracle_char_summary', column: 'max_chaos' });
        ctx.query.projection({ key: 'campaigns', table: 'x_mythic_oracle_char_summary', column: 'active_campaigns' });
        ctx.query.projection({ key: 'npcs', table: 'x_mythic_oracle_char_summary', column: 'total_npcs' });
        ctx.query.ruleField({ key: 'chaos', table: 'x_mythic_oracle_char_summary', column: 'max_chaos', label: 'Mythic Chaos Factor', type: 'number' });
        ctx.query.ruleField({ key: 'campaigns', table: 'x_mythic_oracle_char_summary', column: 'active_campaigns', label: 'Mythic Active Campaigns', type: 'number' });
        ctx.query.ruleField({ key: 'npcs', table: 'x_mythic_oracle_char_summary', column: 'total_npcs', label: 'Mythic UNE Cast Size', type: 'number' });
        ctx.query.sortKey({ key: 'chaos', table: 'x_mythic_oracle_char_summary', column: 'max_chaos', label: 'Mythic Chaos' });
        ctx.query.sortKey({ key: 'campaigns', table: 'x_mythic_oracle_char_summary', column: 'active_campaigns', label: 'Mythic Campaigns' });
        ctx.query.sortKey({ key: 'npcs', table: 'x_mythic_oracle_char_summary', column: 'total_npcs', label: 'Mythic UNE Cast Size' });
    }

    function refreshCharSummary(db, charId) {
        if (!charId || typeof ctx.stores?.chats?.listChatsForChar !== 'function') return;
        const chats = ctx.stores.chats.listChatsForChar(db, charId) || [];
        const ids = chats.map(c => c.id).filter(Boolean);
        let activeCampaigns = 0, maxChaos = 0, totalNpcs = 0;
        const stmt = db.prepare('SELECT enabled, chaos, characters FROM x_mythic_oracle_chats WHERE chat_id = ?');
        for (const cid of ids) {
            const row = stmt.get(cid);
            if (!row || !row.enabled) continue;
            activeCampaigns++;
            if (row.chaos > maxChaos) maxChaos = row.chaos;
            totalNpcs += safeJson(row.characters, []).filter(c => c.active !== false).length;
        }
        if (activeCampaigns === 0) {
            db.prepare('DELETE FROM x_mythic_oracle_char_summary WHERE char_id = ?').run(charId);
        } else {
            db.prepare(`INSERT INTO x_mythic_oracle_char_summary (char_id, active_campaigns, max_chaos, total_npcs, updated_at)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(char_id) DO UPDATE SET
                    active_campaigns = excluded.active_campaigns,
                    max_chaos = excluded.max_chaos,
                    total_npcs = excluded.total_npcs,
                    updated_at = excluded.updated_at`).run(charId, activeCampaigns, maxChaos, totalNpcs, Date.now());
        }
        ctx.report(db, { entity: 'character', op: 'updated', ids: [charId], fields: [`${ID}.summary`] });
    }

    function charIdOfChat(db, chatId) {
        try {
            const row = ctx.stores?.chats?.getChatRow?.(db, chatId);
            return row?.char_id || row?.charId || null;
        } catch { return null; }
    }

    // ---- Presets
    function listPresets(db) {
        const builtIn = Object.values(BUILTIN_PRESETS).map(p => ({
            id: p.id, name: p.name, description: p.description, builtIn: true,
        }));
        const custom = db.prepare('SELECT id, name, description, created_at, updated_at FROM x_mythic_oracle_presets ORDER BY name COLLATE NOCASE').all()
            .map(r => ({ id: r.id, name: r.name, description: r.description, builtIn: false, createdAt: r.created_at, updatedAt: r.updated_at }));
        return [...builtIn, ...custom];
    }

    function getPresetData(db, presetId) {
        if (presetId && BUILTIN_PRESETS[presetId]) return resolvePresetData(BUILTIN_PRESETS[presetId].data);
        if (presetId) {
            const row = db.prepare('SELECT data FROM x_mythic_oracle_presets WHERE id = ?').get(presetId);
            if (row) return resolvePresetData(safeJson(row.data, null));
        }
        const fallbackId = setting(db, 'defaultPreset') || 'classic';
        return resolvePresetData(getBuiltinPreset(fallbackId).data);
    }

    // ---- Chat State
    function defaultState(db) {
        return {
            enabled: setting(db, 'enabledByDefault') === true,
            presetId: setting(db, 'defaultPreset') || 'classic',
            chaos: clampChaos(setting(db, 'defaultChaos')),
            sceneNumber: 1,
            sceneSummary: '',
            characters: [],
            threads: [],
            pending: null,
            updatedAt: Date.now(),
        };
    }

    function readState(db, chatId) {
        const row = db.prepare('SELECT * FROM x_mythic_oracle_chats WHERE chat_id = ?').get(chatId);
        if (!row) return defaultState(db);
        return {
            enabled: !!row.enabled,
            presetId: row.preset_id || 'classic',
            chaos: clampChaos(row.chaos),
            sceneNumber: Math.max(1, row.scene_number || 1),
            sceneSummary: row.scene_summary || '',
            characters: safeJson(row.characters, []),
            threads: safeJson(row.threads, []),
            pending: row.pending ? safeJson(row.pending, null) : null,
            updatedAt: row.updated_at,
        };
    }

    function writeState(db, chatId, next) {
        const now = Date.now();
        db.prepare(`INSERT INTO x_mythic_oracle_chats
            (chat_id, enabled, preset_id, chaos, scene_number, scene_summary, characters, threads, pending, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(chat_id) DO UPDATE SET
                enabled = excluded.enabled,
                preset_id = excluded.preset_id,
                chaos = excluded.chaos,
                scene_number = excluded.scene_number,
                scene_summary = excluded.scene_summary,
                characters = excluded.characters,
                threads = excluded.threads,
                pending = excluded.pending,
                updated_at = excluded.updated_at`).run(
            chatId,
            next.enabled ? 1 : 0,
            String(next.presetId || 'classic'),
            clampChaos(next.chaos),
            Math.max(1, Math.round(Number(next.sceneNumber) || 1)),
            String(next.sceneSummary || '').slice(0, 1000),
            JSON.stringify(Array.isArray(next.characters) ? next.characters : []),
            JSON.stringify(Array.isArray(next.threads) ? next.threads : []),
            next.pending ? JSON.stringify(next.pending) : null,
            now,
        );
        const charId = charIdOfChat(db, chatId);
        if (charId) refreshCharSummary(db, charId);
    }

    function addLog(db, chatId, kind, entry, seq = null) {
        db.prepare('INSERT INTO x_mythic_oracle_log (chat_id, seq, kind, entry, at) VALUES (?, ?, ?, ?, ?)')
            .run(chatId, seq, kind, JSON.stringify(entry), Date.now());
        db.prepare(`DELETE FROM x_mythic_oracle_log WHERE chat_id = ? AND id <= (
            SELECT id FROM x_mythic_oracle_log WHERE chat_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?
        )`).run(chatId, chatId, LOG_MAX);
    }

    function readLog(db, chatId, limit = 80) {
        return db.prepare('SELECT id, seq, kind, entry, at FROM x_mythic_oracle_log WHERE chat_id = ? ORDER BY id DESC LIMIT ?')
            .all(chatId, limit)
            .map(r => ({ id: r.id, seq: r.seq, kind: r.kind, at: r.at, ...safeJson(r.entry, {}) }));
    }

    function saveTurn(db, chatId, msgDigest, data, seq = null) {
        db.prepare('DELETE FROM x_mythic_oracle_turns WHERE chat_id = ? AND msg_digest = ?').run(chatId, msgDigest);
        db.prepare('INSERT INTO x_mythic_oracle_turns (chat_id, msg_digest, seq, data, created_at) VALUES (?, ?, ?, ?, ?)')
            .run(chatId, msgDigest, seq, JSON.stringify(data), Date.now());
        db.prepare(`DELETE FROM x_mythic_oracle_turns WHERE chat_id = ? AND id <= (
            SELECT id FROM x_mythic_oracle_turns WHERE chat_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?
        )`).run(chatId, chatId, TURNS_MAX);
    }

    function readTurns(db, chatId, limit = 60) {
        return db.prepare('SELECT id, msg_digest, seq, data, created_at FROM x_mythic_oracle_turns WHERE chat_id = ? ORDER BY id DESC LIMIT ?')
            .all(chatId, limit)
            .map(r => ({ id: r.id, msgDigest: r.msg_digest, seq: r.seq, createdAt: r.created_at, ...safeJson(r.data, {}) }));
    }

    function findTurnForDigest(db, chatId, msgDigest) {
        if (!msgDigest) return null;
        const row = db.prepare('SELECT id, msg_digest, seq, data, created_at FROM x_mythic_oracle_turns WHERE chat_id = ? AND msg_digest = ? ORDER BY id DESC LIMIT 1')
            .get(chatId, msgDigest);
        if (!row) return null;
        return { id: row.id, msgDigest: row.msg_digest, seq: row.seq, createdAt: row.created_at, ...safeJson(row.data, {}) };
    }

    function saveSnapshot(db, chatId, seq, digest, state, { directed } = {}) {
        if (seq == null || !digest) return;
        const slim = {
            chaos: state.chaos,
            sceneNumber: state.sceneNumber,
            sceneSummary: state.sceneSummary,
            characters: state.characters,
            threads: state.threads,
            // false = taken before the Scene Director read this reply (a swipe back to it reruns the Director)
            ...(typeof directed === 'boolean' ? { directed } : {}),
        };
        db.prepare('INSERT OR REPLACE INTO x_mythic_oracle_snapshots (chat_id, seq, digest, state, created_at) VALUES (?, ?, ?, ?, ?)')
            .run(chatId, seq, digest, JSON.stringify(slim), Date.now());
        // Keep the newest SNAPSHOTS_PER_SEQ alternates of a message (its baseline row always stays)
        db.prepare(`DELETE FROM x_mythic_oracle_snapshots WHERE chat_id = ? AND seq = ? AND digest != ? AND digest NOT IN (
            SELECT digest FROM x_mythic_oracle_snapshots WHERE chat_id = ? AND seq = ? AND digest != ? ORDER BY created_at DESC LIMIT ?)`)
            .run(chatId, seq, BEFORE_REPLY, chatId, seq, BEFORE_REPLY, SNAPSHOTS_PER_SEQ);
    }

    function snapshotFor(db, chatId, seq, digest) {
        const row = db.prepare('SELECT state FROM x_mythic_oracle_snapshots WHERE chat_id = ? AND seq = ? AND digest = ?').get(chatId, seq, digest);
        return row ? safeJson(row.state, null) : null;
    }

    // The campaign before the reply at seq: its own baseline, else the newest snapshot of an earlier message
    function snapshotBefore(db, chatId, seq) {
        const own = snapshotFor(db, chatId, seq, BEFORE_REPLY);
        if (own) return own;
        const row = db.prepare('SELECT state FROM x_mythic_oracle_snapshots WHERE chat_id = ? AND seq < ? AND digest != ? ORDER BY seq DESC, created_at DESC LIMIT 1').get(chatId, seq, BEFORE_REPLY);
        return row ? safeJson(row.state, null) : null;
    }

    // Lay a snapshot's campaign fields over the live state (enabled, preset and pending stay as they are)
    function applySnapshot(cur, snap) {
        return {
            ...cur,
            chaos: snap.chaos ?? cur.chaos,
            sceneNumber: snap.sceneNumber ?? cur.sceneNumber,
            sceneSummary: snap.sceneSummary ?? cur.sceneSummary,
            characters: Array.isArray(snap.characters) ? snap.characters : cur.characters,
            threads: Array.isArray(snap.threads) ? snap.threads : cur.threads,
        };
    }

    // ---- History formatting helper
    function recentHistoryText(db, chatId, maxTurns = 10) {
        const chat = ctx.prompt.read(db, chatId);
        if (!chat || !chat.history.length) return { text: '', chat };
        const slice = chat.history.slice(-maxTurns);
        const lines = slice.map(({ msg }) => {
            const who = msg.is_user ? (chat.userName || 'Player') : (chat.charName || 'Character');
            return `${who}: ${shownText(msg).slice(0, 1800)}`;
        });
        return { text: lines.join('\n\n'), chat };
    }

    function llmParams(db, { json = true } = {}) {
        const maxTokens = clampInt(setting(db, 'maxTokens'), 256, 16000, 1024);
        const effort = setting(db, 'reasoning');
        const params = { maxTokens, temperature: 0.25, ...(json ? { json: true } : {}) };
        if (EFFORTS.includes(effort)) params.reasoning = { effort };
        return params;
    }

    // The newest user message in the stored history and the analyzed turn keyed to its text
    function latestUserTurn(db, chatId) {
        const history = ctx.prompt.read(db, chatId)?.history || [];
        for (let i = history.length - 1; i >= 0; i--) {
            if (!history[i].msg?.is_user) continue;
            const digest = digestOf(shownText(history[i].msg));
            return { entry: history[i], digest, turn: findTurnForDigest(db, chatId, digest) };
        }
        return { entry: null, digest: null, turn: null };
    }

    function latestTurnForPrompt(db, chatId, state) {
        const { turn } = latestUserTurn(db, chatId);
        const pending = state.pending;
        if (!turn && !pending) return null;
        return {
            rolls: [...(turn?.rolls || []), ...(pending?.rolls || [])],
            events: [...(turn?.events || []), ...(pending?.events || [])],
            sceneCheck: pending?.sceneCheck || turn?.sceneCheck || null,
            strict: !!turn?.strict,
        };
    }

    function verdictText(db, chatId, state) {
        const turn = latestTurnForPrompt(db, chatId, state);
        return formatVerdictBlock(turn, setting(db, 'narrationRules'), { strict: !!turn?.strict });
    }

    function updateTurnData(db, turnId, data) {
        db.prepare('UPDATE x_mythic_oracle_turns SET data = ? WHERE id = ?').run(JSON.stringify(data), turnId);
    }

    // ---- Dynamic Virtual Lorebook (lore.candidates) & Chat Export (chat.export)
    if (ctx.hooks) {
        ctx.hooks.add('lore.candidates', (books, { db, chatId }) => {
            if (!chatId || setting(db, 'virtualLorebook') === false) return undefined;
            const state = readState(db, chatId);
            if (!state.enabled) return undefined;
            const entries = {};
            let uid = 1;
            for (const c of (state.characters || []).filter(x => x.active !== false)) {
                const keys = keywordsFromText(c.name);
                if (!keys.length) continue;
                const [head, ...rest] = profileLoreLines(c);
                const lines = [`[Mythic Profile — ${head}]`, ...rest];
                entries[String(uid)] = { uid, comment: `Mythic: ${c.name}`, key: keys, content: lines.join('\n'), constant: false, disable: false };
                uid++;
            }
            for (const t of (state.threads || []).filter(x => x.status !== 'resolved')) {
                const keys = keywordsFromText(t.title);
                if (!keys.length) continue;
                entries[String(uid)] = { uid, comment: `Thread: ${t.title}`, key: keys, content: `[Active Mythic Plot Thread]: ${t.title}`, constant: false, disable: false };
                uid++;
            }
            if (!Object.keys(entries).length) return undefined;
            return [...(Array.isArray(books) ? books : []), { name: `ext:${ID}:cast`, data: { entries } }];
        });

        ctx.hooks.add('chat.export', (rows, { db, chatId }) => {
            if (!chatId || !Array.isArray(rows) || !rows.length) return undefined;
            const row = db.prepare('SELECT 1 FROM x_mythic_oracle_chats WHERE chat_id = ?').get(chatId);
            if (!row) return undefined;
            const state = readState(db, chatId);
            const log = readLog(db, chatId, 100);
            const header = { ...rows[0], mythic_oracle: { version: ctx.manifest.version, state, log } };
            return [header, ...rows.slice(1)];
        });

        // Anti-softening audit: reads the finished narrator reply against the locked verdicts.
        // It never rewrites the reply (answers undefined); it records the finding on the turn,
        // where the message badge offers a strict regenerate.
        ctx.hooks.add('reply.final', (text, info) => {
            const { db, chatId } = info || {};
            if (info?.surface !== 'chat' || !chatId || info.mode === 'continue' || info.interrupted) return undefined;
            if (setting(db, 'softeningCheck') === false) return undefined;
            const state = readState(db, chatId);
            if (!state.enabled) return undefined;
            const { turn } = latestUserTurn(db, chatId);
            const rolls = [...(turn?.rolls || []), ...(state.pending?.rolls || [])];
            const found = detectSoftening(text, rolls);
            if (!found.checked) return undefined;
            db.transaction(() => {
                const audit = { softened: found.softened, hits: found.hits, mode: info.mode, at: Date.now() };
                if (turn?.id) {
                    const data = safeJson(db.prepare('SELECT data FROM x_mythic_oracle_turns WHERE id = ?').get(turn.id)?.data, {});
                    updateTurnData(db, turn.id, { ...data, audit });
                }
                if (found.softened) {
                    addLog(db, chatId, 'audit', {
                        hits: found.hits,
                        summary: `Narrator may have softened a locked No ("${found.hits.join('", "')}")`,
                    }, turn?.seq ?? null);
                }
                reportChat(db, chatId, found.softened ? ['audit', 'log'] : ['audit']);
            })();
            return undefined;
        });
    }

    // ---- Prompt Blocks (both follow the "Prompt injection placement" setting; the verdict lands after the state)
    function placementFor(db) {
        const placement = PLACEMENTS.includes(setting(db, 'placement')) ? setting(db, 'placement') : 'at_depth';
        const role = ROLES.includes(setting(db, 'role')) ? setting(db, 'role') : 'system';
        const depth = clampInt(setting(db, 'depth'), 0, 20, 0);
        return { placement, role, depth };
    }

    ctx.prompt.addBlock({
        id: 'state',
        position: 'at_depth',
        depth: 0,
        role: 'system',
        text: ({ db, chatId }) => {
            if (!chatId) return '';
            const state = readState(db, chatId);
            if (!state.enabled) return '';
            const { placement, role, depth } = placementFor(db);
            if (placement === 'none') return '';
            const text = formatStateBlock(state);
            if (!text) return '';
            return { text, position: placement, depth, role, order: 90 };
        },
    });

    ctx.prompt.addBlock({
        id: 'verdict',
        position: 'at_depth',
        depth: 0,
        role: 'system',
        text: ({ db, chatId }) => {
            if (!chatId) return '';
            const state = readState(db, chatId);
            if (!state.enabled) return '';
            const { placement, role, depth } = placementFor(db);
            if (placement === 'none') return '';
            const text = verdictText(db, chatId, state);
            if (!text) return '';
            return { text, position: placement, depth, role, order: 110 };
        },
    });

    // ---- Custom Macros
    ctx.macros.add('mythic_chaos', ({ db, chatId }) => (chatId ? String(readState(db, chatId).chaos) : '5'));
    ctx.macros.add('mythic_scene', ({ db, chatId }) => {
        if (!chatId) return '';
        const s = readState(db, chatId);
        return `Scene #${s.sceneNumber}${s.sceneSummary ? `: ${s.sceneSummary}` : ''}`;
    });
    ctx.macros.add('mythic_threads', ({ db, chatId }) => {
        if (!chatId) return '';
        const list = (readState(db, chatId).threads || []).filter(t => t.status !== 'resolved').map(t => `- ${t.title}`);
        return list.join('\n');
    });
    ctx.macros.add('mythic_characters', ({ db, chatId }) => {
        if (!chatId) return '';
        const list = (readState(db, chatId).characters || []).filter(c => c.active !== false)
            .map(characterLine);
        return list.join('\n');
    });
    ctx.macros.add('mythic_verdict', ({ db, chatId }) => {
        if (!chatId) return '';
        return verdictText(db, chatId, readState(db, chatId));
    });
    ctx.macros.add('mythic_state', ({ db, chatId }) => (chatId ? formatStateBlock(readState(db, chatId)) : ''));

    // ---- OOC Assistant Context Source
    ctx.assistant.addSource({
        id: 'state',
        label: 'Mythic Oracle (Chaos, NPCs, Threads, Log)',
        defaultOn: true,
        read: ({ db, chatId }) => {
            if (!chatId) return '';
            const s = readState(db, chatId);
            if (!s.enabled) return '';
            const parts = [formatStateBlock(s)];
            const log = readLog(db, chatId, 8);
            if (log.length) {
                parts.push('Recent Oracle Log:');
                for (const item of log) {
                    parts.push(`- [${item.kind}] ${item.summary || item.focus || item.question || ''}`);
                }
            }
            const sample = JSON.stringify({ question: 'Does the guard notice?', odds: '50/50' });
            parts.push(`You can suggest an interactive Fate Roll button by emitting a fenced mythic-oracle-roll JSON block: ${sample}`);
            return parts.join('\n');
        },
    });

    // ---- Background Scene Director Job
    const directorKey = (chatId) => `director:${chatId}`;

    // Characters the page sends back (NPC tab edits) keep their shape but every string that reaches a prompt is capped
    const capStr = (v, n) => String(v ?? '').slice(0, n);
    function boundCharacter(c) {
        const une = c.une && typeof c.une === 'object'
            ? Object.fromEntries(Object.entries(c.une).slice(0, 12).map(([k, v]) => [capStr(k, 40), capStr(v, 80)]))
            : undefined;
        const { profileSource, ...rest } = c;
        return {
            ...rest,
            id: capStr(c.id, 40), name: capStr(c.name, 80), type: capStr(c.type || 'NPC', 32), notes: capStr(c.notes, 200),
            ...(une ? { une } : {}),
            ...(profileSource === 'written' || profileSource === 'rolled' ? { profileSource } : {}),
        };
    }

    // Established characters keep the profile the model wrote from the story; strangers get UNE dice
    // (UNE is for the game "stuck on who?"; its Rule of Negative Inference drops rolled terms that clash).
    function profileFor(c, presetData) {
        if (c?.known && c.profile) return { une: { ...c.profile }, profileSource: 'written' };
        return { une: generateUneNpc(presetData.une, { rng: cryptoRng }), profileSource: 'rolled' };
    }
    const isWorking = (db, chatId) => ctx.jobs.list(db).some(j => j.key === directorKey(chatId) && (j.status === 'queued' || j.status === 'running'));

    // A reply's own snapshot says the Director already read it (set when a pass writes, restored by a swipe back)
    const alreadyDirected = (db, chatId, seq, digest) => snapshotFor(db, chatId, seq, digest)?.directed === true;

    // force: the reader asked for it (Update Scene); otherwise a reply the Director already read is skipped, so a
    // pass queued or running while the reader swiped away and back never applies twice
    async function runDirectorPass(db, chatId, { signal, force = false } = {}) {
        const state = readState(db, chatId);
        if (!state.enabled) return;
        const presetData = getPresetData(db, state.presetId);
        const { text: historyText, chat } = recentHistoryText(db, chatId, clampInt(setting(db, 'historyTurns'), 4, 30, 10));
        if (!chat || !chat.history.length) return;
        const lastEntry = chat.history[chat.history.length - 1];
        const startDigest = digestOf(shownText(lastEntry.msg));
        if (!force && alreadyDirected(db, chatId, lastEntry.seq, startDigest)) return;

        const messages = buildDirectorMessages({
            state,
            historyText,
            customPrompt: setting(db, 'directorPrompt'),
            fence: ctx.prompt.fence,
            charName: chat.charName,
            userName: chat.userName,
        });

        const ans = await ctx.llm.chat(db, {
            messages,
            profileSetting: 'directorProfileId',
            chatId,
            params: llmParams(db, { json: true }),
        }, { signal });

        if (signal?.aborted) return;
        const parsed = parseDirectorOutput(ans.content);
        if (!parsed) throw new Error('Scene Director returned invalid JSON');
        const lastDigest = digestOf(shownText(lastEntry.msg));

        db.transaction(() => {
            if (!ctx.stores.chats.chatExists(db, chatId)) return;
            // The reader swiped or regenerated while the model was thinking: this pass read a reply
            // that is no longer the one shown, so it must not write over the live state.
            const nowHistory = ctx.prompt.read(db, chatId)?.history || [];
            const nowLast = nowHistory[nowHistory.length - 1];
            if (!nowLast || nowLast.seq !== lastEntry.seq || digestOf(shownText(nowLast.msg)) !== lastDigest) return;
            // Swiped away and back while the model thought: the restored state already carries this reply's pass
            if (!force && alreadyDirected(db, chatId, lastEntry.seq, lastDigest)) return;
            const cur = readState(db, chatId);
            const oldChaos = cur.chaos;
            if (parsed.sceneOutcome === 'chaotic') cur.chaos = clampChaos(cur.chaos + 1);
            else if (parsed.sceneOutcome === 'player_in_control') cur.chaos = clampChaos(cur.chaos - 1);

            if (parsed.sceneSummary) cur.sceneSummary = parsed.sceneSummary;

            const byName = new Map(cur.characters.map(c => [c.name.toLowerCase(), c]));
            for (const rem of parsed.removeCharacters) {
                const hit = byName.get(rem.toLowerCase());
                if (hit) hit.active = false;
            }
            for (const add of parsed.addCharacters) {
                const key = add.name.toLowerCase();
                if (!byName.has(key)) {
                    const npc = {
                        id: `npc_${crypto.randomBytes(4).toString('hex')}`,
                        name: add.name,
                        type: add.type || 'NPC',
                        notes: add.notes || '',
                        ...profileFor(add, presetData),
                        active: true,
                    };
                    cur.characters.push(npc);
                    byName.set(key, npc);
                } else {
                    const hit = byName.get(key);
                    hit.active = true;
                    if (add.notes) hit.notes = add.notes;
                }
            }

            const byTitle = new Map(cur.threads.map(t => [t.title.toLowerCase(), t]));
            for (const resTitle of parsed.resolveThreads) {
                const hit = byTitle.get(resTitle.toLowerCase());
                if (hit) hit.status = 'resolved';
            }
            for (const addTitle of parsed.addThreads) {
                if (!byTitle.has(addTitle.toLowerCase())) {
                    const th = { id: `th_${crypto.randomBytes(4).toString('hex')}`, title: addTitle, status: 'active' };
                    cur.threads.push(th);
                    byTitle.set(addTitle.toLowerCase(), th);
                }
            }

            cur.pending = null;
            writeState(db, chatId, cur);
            saveSnapshot(db, chatId, lastEntry.seq, lastDigest, cur, { directed: true });
            addLog(db, chatId, 'director', {
                outcome: parsed.sceneOutcome,
                chaosBefore: oldChaos,
                chaosAfter: cur.chaos,
                justification: parsed.justification,
                summary: `${parsed.sceneOutcome} (Chaos ${oldChaos} -> ${cur.chaos})${parsed.justification ? `: ${parsed.justification}` : ''}`,
            }, lastEntry.seq);
            reportChat(db, chatId, ['state', 'log']);
        })();
    }

    // Watch library writes: branch cloning, chat delete rollup, message seq linking & auto Scene Director
    const directorWanted = (db) => setting(db, 'autoSceneUpdate') !== false;
    function queueDirector(db, chatId, { force = false } = {}) {
        return ctx.jobs.run(db, {
            key: directorKey(chatId),
            label: 'Mythic Oracle: updating scene',
            run: async (job) => {
                job.progress({ note: 'Reviewing turn and Chaos Factor...' });
                await runDirectorPass(job.db, chatId, { signal: job.signal, force });
            },
        });
    }

    ctx.events.on((records, { db }) => {
        for (const rec of records) {
            // Branch-aware timeline cloning
            if (rec.entity === 'chat' && rec.op === 'created' && rec.branchOf?.chatId && Array.isArray(rec.ids)) {
                const srcId = rec.branchOf.chatId;
                const branchSeq = rec.branchOf.seq;
                const srcRow = db.prepare('SELECT * FROM x_mythic_oracle_chats WHERE chat_id = ?').get(srcId);
                if (srcRow && srcRow.enabled) {
                    const snap = db.prepare('SELECT state FROM x_mythic_oracle_snapshots WHERE chat_id = ? AND seq <= ? AND digest != ? ORDER BY seq DESC, created_at DESC LIMIT 1')
                        .get(srcId, branchSeq, BEFORE_REPLY);
                    const base = snap ? safeJson(snap.state, null) : readState(db, srcId);
                    // Only turns linked to a message the branch keeps; unsent analyses stay with the source chat
                    const turns = db.prepare('SELECT msg_digest, seq, data, created_at FROM x_mythic_oracle_turns WHERE chat_id = ? AND seq IS NOT NULL AND seq <= ?')
                        .all(srcId, branchSeq);
                    for (const newChatId of rec.ids) {
                        db.transaction(() => {
                            writeState(db, newChatId, {
                                enabled: true,
                                presetId: srcRow.preset_id || 'classic',
                                chaos: base?.chaos ?? srcRow.chaos,
                                sceneNumber: base?.sceneNumber ?? srcRow.scene_number,
                                sceneSummary: base?.sceneSummary ?? srcRow.scene_summary,
                                characters: base?.characters ?? safeJson(srcRow.characters, []),
                                threads: base?.threads ?? safeJson(srcRow.threads, []),
                                pending: null,
                            });
                            const insTurn = db.prepare('INSERT INTO x_mythic_oracle_turns (chat_id, msg_digest, seq, data, created_at) VALUES (?, ?, ?, ?, ?)');
                            for (const t of turns) insTurn.run(newChatId, t.msg_digest, t.seq, t.data, t.created_at);
                            addLog(db, newChatId, 'branch', {
                                fromChatId: srcId,
                                atSeq: branchSeq,
                                summary: `Timeline branched from message #${branchSeq} (Chaos ${base?.chaos ?? srcRow.chaos})`,
                            }, branchSeq);
                            reportChat(db, newChatId, ['state', 'log']);
                        })();
                    }
                }
                continue;
            }
            if (rec.entity === 'chat' && rec.op === 'deleted' && rec.charId) {
                db.transaction(() => {
                    refreshCharSummary(db, rec.charId);
                })();
                continue;
            }
            if (rec.entity !== 'message' || rec.op !== 'created' || !rec.chatId) continue;
            const chatId = rec.chatId;
            const state = readState(db, chatId);
            if (!state.enabled) continue;
            const seqs = Array.isArray(rec.ids) ? rec.ids : [];
            if (!seqs.length) continue;

            const chat = ctx.prompt.read(db, chatId);
            if (!chat) continue;
            let sawAssistantReply = false;

            db.transaction(() => {
                for (const seq of seqs) {
                    const entry = chat.history.find(h => h.seq === seq);
                    if (!entry) continue;
                    const digest = digestOf(shownText(entry.msg));
                    if (entry.msg.is_user) {
                        db.prepare('UPDATE x_mythic_oracle_turns SET seq = ? WHERE chat_id = ? AND msg_digest = ? AND seq IS NULL')
                            .run(seq, chatId, digest);
                        saveSnapshot(db, chatId, seq, digest, state);
                    } else {
                        sawAssistantReply = true;
                        if (state.pending) {
                            state.pending = null;
                            writeState(db, chatId, state);
                            reportChat(db, chatId, ['state']);
                        }
                        saveSnapshot(db, chatId, seq, BEFORE_REPLY, state);
                        saveSnapshot(db, chatId, seq, digest, state, directorWanted(db) ? { directed: false } : {});
                    }
                }
            })();

            if (sawAssistantReply && directorWanted(db)) queueDirector(db, chatId);
        }
    });

    // =========================================================================
    // REST Routes (/api/ext/mythic-oracle/...)
    // =========================================================================

    // ---- Global Atlas overview (shell.view) & Character Campaigns (character.details.tab)
    router.get('/atlas', (req, res) => {
        const rows = req.db.prepare('SELECT * FROM x_mythic_oracle_chats ORDER BY updated_at DESC LIMIT 200').all();
        const campaigns = [];
        const codex = [];
        for (const r of rows) {
            const chars = safeJson(r.characters, []);
            const threads = safeJson(r.threads, []);
            const chatMeta = ctx.stores?.chats?.getChatRow?.(req.db, r.chat_id) || null;
            const names = ctx.prompt.names?.(req.db, r.chat_id) || null;
            const camp = {
                chatId: r.chat_id,
                chatName: chatMeta?.name || r.chat_id,
                charId: chatMeta?.char_id || null,
                charName: names?.charName || '',
                enabled: !!r.enabled,
                presetId: r.preset_id,
                chaos: clampChaos(r.chaos),
                sceneNumber: r.scene_number,
                sceneSummary: r.scene_summary,
                activeNpcs: chars.filter(c => c.active !== false).length,
                activeThreads: threads.filter(t => t.status !== 'resolved').length,
                updatedAt: r.updated_at,
            };
            campaigns.push(camp);
            for (const c of chars) codex.push({ ...c, chatId: r.chat_id, chatName: camp.chatName, charName: camp.charName });
        }
        res.json({ campaigns, codex, presets: listPresets(req.db) });
    });

    router.get('/characters/:charId/campaigns', (req, res) => {
        const charId = req.params.charId;
        const chats = ctx.stores?.chats?.listChatsForChar?.(req.db, charId) || [];
        const stmt = req.db.prepare('SELECT * FROM x_mythic_oracle_chats WHERE chat_id = ?');
        const campaigns = [];
        for (const ch of chats) {
            const r = stmt.get(ch.id);
            if (!r) continue;
            campaigns.push({
                chatId: ch.id,
                chatName: ch.name || ch.id,
                enabled: !!r.enabled,
                chaos: clampChaos(r.chaos),
                sceneNumber: r.scene_number,
                sceneSummary: r.scene_summary,
                characters: safeJson(r.characters, []),
                threads: safeJson(r.threads, []),
                updatedAt: r.updated_at,
            });
        }
        res.json({ charId, campaigns });
    });

    router.post('/une/roll', (req, res) => {
        const presetData = getPresetData(req.db, req.body?.presetId);
        res.json({ une: generateUneNpc(presetData.une, { rng: cryptoRng }) });
    });

    // Roll a twist for one lorebook entry; optionally queue it into the open chat's next reply
    router.post('/lore/twist', (req, res) => {
        const b = req.body || {};
        const entry = b.entry && typeof b.entry === 'object' ? b.entry : {};
        const keys = (Array.isArray(entry.key) ? entry.key : []).map(k => String(k ?? '').trim()).filter(Boolean).slice(0, 8);
        const label = String(entry.comment || keys[0] || '').trim().slice(0, 100);
        const content = String(entry.content || '').replace(/\s+/g, ' ').trim().slice(0, MAX_LORE_TEXT);
        const chatId = typeof b.chatId === 'string' && b.chatId ? b.chatId : null;
        if (chatId && !ctx.stores.chats.chatExists(req.db, chatId)) return res.status(404).json({ error: 'Chat not found' });
        const state = chatId ? readState(req.db, chatId) : null;
        const presetData = getPresetData(req.db, b.presetId || state?.presetId);
        const event = generateRandomEvent(state || {}, presetData, { rng: cryptoRng });
        const meaning = { action: event.action, subject: event.subject, descriptor: event.descriptor };
        // The twist is about this entry: it names it as the thread and carries its text for the narrator
        if (label) event.threads = [label, ...event.threads.filter(t => t !== label)];
        if (label || content) event.lore = `${label}${label && content ? ': ' : ''}${content}`.slice(0, MAX_LORE_TEXT);
        let queued = false;
        if (chatId && b.attach === true) {
            req.db.transaction(() => {
                const cur = readState(req.db, chatId);
                if (event.newNpcs?.length) cur.characters.push(...event.newNpcs);
                const p = cur.pending || { rolls: [], events: [], sceneCheck: null };
                p.events.push(event);
                cur.pending = p;
                writeState(req.db, chatId, cur);
                addLog(req.db, chatId, 'lore', {
                    event,
                    summary: `Lore twist for "${label || 'entry'}": ${meaning.action} + ${meaning.subject} (${event.focus})`,
                });
                reportChat(req.db, chatId, ['state', 'log']);
            })();
            queued = true;
        }
        res.json({ label, meaning, event, queued });
    });

    router.post('/chats/:chatId/une/:npcId/promote', ctx.requireChat, (req, res) => {
        const { chatId, npcId } = req.params;
        const state = readState(req.db, chatId);
        const npc = (state.characters || []).find(c => c.id === npcId);
        if (!npc) return res.status(404).json({ error: 'NPC not found in this chat' });
        if (!ctx.stores?.worlds?.createWorldEntry || !ctx.stores?.worldLinks?.ensureWorld) {
            return res.status(501).json({ error: 'World store unavailable' });
        }
        const names = ctx.prompt.names?.(req.db, chatId) || null;
        const headWorld = ctx.stores.worldLinks.headWorldFor?.(req.db, 'chat', chatId);
        const worldName = String(req.body?.worldName || headWorld || `Mythic Cast - ${names?.charName || chatId}`).trim().slice(0, 100);
        const contentLines = profileLoreLines(npc).join('\n');

        const created = req.db.transaction(() => {
            ctx.stores.worldLinks.ensureWorld(req.db, worldName);
            ctx.stores.worldLinks.applyWorldsFor?.(req.db, 'chat', chatId, { add: [worldName], ensure: true });
            const entry = ctx.stores.worlds.createWorldEntry(req.db, worldName, {
                comment: `Mythic: ${npc.name}`,
                key: keywordsFromText(npc.name),
                keysecondary: [],
                content: contentLines,
                constant: false,
                disable: false,
                selective: true,
            });
            addLog(req.db, chatId, 'lore', { worldName, npcName: npc.name, summary: `Promoted ${npc.name} to lorebook "${worldName}"` });
            reportChat(req.db, chatId, ['log']);
            return entry;
        })();
        res.json({ worldName, entry: created });
    });

    router.post('/chats/:chatId/turns/:turnId/rolls/:rollIdx/reroll', ctx.requireChat, (req, res) => {
        const chatId = req.params.chatId;
        const turnId = Number.parseInt(req.params.turnId, 10);
        const idx = Number.parseInt(req.params.rollIdx, 10);
        const row = req.db.prepare('SELECT id, seq, data FROM x_mythic_oracle_turns WHERE id = ? AND chat_id = ?').get(turnId, chatId);
        if (!row) return res.status(404).json({ error: 'Turn not found' });
        const data = safeJson(row.data, {});
        if (!Array.isArray(data.rolls) || idx < 0 || idx >= data.rolls.length) return res.status(400).json({ error: 'Invalid roll index' });

        const state = readState(req.db, chatId);
        const presetData = getPresetData(req.db, state.presetId);
        const prev = data.rolls[idx];
        const nextRoll = rollFateQuestion({ question: prev.question, odds: prev.odds, justification: prev.justification }, state.chaos, {
            fateChart: presetData.fateChart,
            eventTrigger: triggerMode(req.db),
            rng: cryptoRng,
        });
        data.rolls[idx] = nextRoll;
        delete data.audit; // the old audit judged a reply to the old verdict
        let newEvent = null;
        if (nextRoll.randomEventTriggered) {
            newEvent = generateRandomEvent(state, presetData, { rng: cryptoRng });
            data.events = [...(data.events || []), newEvent];
        }
        // Only the newest turn may change the live campaign; rerolling an old turn rewrites that turn's
        // record (shown at its message) but leaves the present alone, so time travel and now stay consistent.
        const { turn: latest } = latestUserTurn(req.db, chatId);
        const isLatest = row.seq == null || latest?.id === turnId;
        req.db.transaction(() => {
            updateTurnData(req.db, turnId, data);
            if (isLatest && newEvent?.newNpcs?.length) {
                const cur = readState(req.db, chatId);
                cur.characters.push(...newEvent.newNpcs);
                writeState(req.db, chatId, cur);
            }
            addLog(req.db, chatId, 'reroll', { roll: nextRoll, summary: `Rerolled "${nextRoll.question}": ${prev.outcome} -> ${nextRoll.outcome} (d100=${nextRoll.roll})${isLatest ? '' : ' (past turn, live state unchanged)'}` }, row.seq);
            reportChat(req.db, chatId, ['state', 'log']);
        })();
        res.json({ roll: nextRoll, event: newEvent, appliedToLive: isLatest });
    });

    // After a softened draft: make the verdict block demand the full failure on the next regenerate
    router.post('/chats/:chatId/turns/:turnId/strict', ctx.requireChat, (req, res) => {
        const chatId = req.params.chatId;
        const turnId = Number.parseInt(req.params.turnId, 10);
        const row = req.db.prepare('SELECT id, seq, data FROM x_mythic_oracle_turns WHERE id = ? AND chat_id = ?').get(turnId, chatId);
        if (!row) return res.status(404).json({ error: 'Turn not found' });
        const data = safeJson(row.data, {});
        data.strict = req.body?.on !== false;
        req.db.transaction(() => {
            updateTurnData(req.db, turnId, data);
            reportChat(req.db, chatId, ['audit']);
        })();
        res.json({ strict: data.strict });
    });

    router.patch('/chats/:chatId/turns/:turnId/rolls/:rollIdx/override', ctx.requireChat, (req, res) => {
        const chatId = req.params.chatId;
        const turnId = Number.parseInt(req.params.turnId, 10);
        const idx = Number.parseInt(req.params.rollIdx, 10);
        const outcome = String(req.body?.outcome || '');
        if (!VALID_OUTCOMES.includes(outcome)) return res.status(400).json({ error: 'Invalid outcome' });
        const row = req.db.prepare('SELECT id, seq, data FROM x_mythic_oracle_turns WHERE id = ? AND chat_id = ?').get(turnId, chatId);
        if (!row) return res.status(404).json({ error: 'Turn not found' });
        const data = safeJson(row.data, {});
        if (!Array.isArray(data.rolls) || idx < 0 || idx >= data.rolls.length) return res.status(400).json({ error: 'Invalid roll index' });
        const prev = data.rolls[idx].outcome;
        data.rolls[idx] = { ...data.rolls[idx], outcome, exceptional: outcome.startsWith('Exceptional'), overridden: true };
        delete data.audit;
        req.db.transaction(() => {
            updateTurnData(req.db, turnId, data);
            addLog(req.db, chatId, 'override', { summary: `Overrode "${data.rolls[idx].question}": ${prev} -> ${outcome}` }, row.seq);
            reportChat(req.db, chatId, ['state', 'log']);
        })();
        res.json({ roll: data.rolls[idx] });
    });

    router.get('/presets', (req, res) => {
        res.json({ presets: listPresets(req.db) });
    });

    router.get('/presets/:id', (req, res) => {
        const id = req.params.id;
        // Answer the resolved tables, so the editor and an export always carry every table
        if (BUILTIN_PRESETS[id]) {
            const p = BUILTIN_PRESETS[id];
            return res.json({ preset: { id: p.id, name: p.name, description: p.description, builtIn: true, data: resolvePresetData(p.data) } });
        }
        const row = req.db.prepare('SELECT * FROM x_mythic_oracle_presets WHERE id = ?').get(id);
        if (!row) return res.status(404).json({ error: 'Preset not found' });
        res.json({
            preset: {
                id: row.id, name: row.name, description: row.description,
                builtIn: false, data: resolvePresetData(safeJson(row.data, {})),
            },
        });
    });

    router.post('/presets', (req, res) => {
        const check = validatePreset(req.body);
        if (!check.ok) return res.status(400).json({ error: check.error });
        const id = `custom_${crypto.randomBytes(4).toString('hex')}`;
        const now = Date.now();
        req.db.prepare('INSERT INTO x_mythic_oracle_presets (id, name, description, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
            .run(id, check.preset.name, check.preset.description, JSON.stringify(check.preset.data), now, now);
        res.status(201).json({ id, preset: { id, ...check.preset, builtIn: false }, warnings: check.warnings });
    });

    router.put('/presets/:id', (req, res) => {
        const id = req.params.id;
        if (BUILTIN_PRESETS[id]) return res.status(400).json({ error: 'Built-in presets are read-only; save a copy instead' });
        const check = validatePreset(req.body);
        if (!check.ok) return res.status(400).json({ error: check.error });
        const info = req.db.prepare('UPDATE x_mythic_oracle_presets SET name = ?, description = ?, data = ?, updated_at = ? WHERE id = ?')
            .run(check.preset.name, check.preset.description, JSON.stringify(check.preset.data), Date.now(), id);
        if (!info.changes) return res.status(404).json({ error: 'Preset not found' });
        res.json({ id, preset: { id, ...check.preset, builtIn: false }, warnings: check.warnings });
    });

    router.delete('/presets/:id', (req, res) => {
        const id = req.params.id;
        if (BUILTIN_PRESETS[id]) return res.status(400).json({ error: 'Built-in presets cannot be deleted' });
        const info = req.db.prepare('DELETE FROM x_mythic_oracle_presets WHERE id = ?').run(id);
        if (!info.changes) return res.status(404).json({ error: 'Preset not found' });
        res.json({ ok: true });
    });

    // ---- Chat state
    router.get('/chats/:chatId', ctx.requireChat, (req, res) => {
        const chatId = req.params.chatId;
        const state = readState(req.db, chatId);
        res.json({
            state,
            turns: readTurns(req.db, chatId, 60),
            log: readLog(req.db, chatId, 80),
            presets: listPresets(req.db),
            working: isWorking(req.db, chatId),
            settings: {
                autoAnalyze: setting(req.db, 'autoAnalyze') !== false,
                autoSceneUpdate: setting(req.db, 'autoSceneUpdate') !== false,
                eventTrigger: triggerMode(req.db),
                softeningCheck: setting(req.db, 'softeningCheck') !== false,
            },
        });
    });

    router.patch('/chats/:chatId', ctx.requireChat, (req, res) => {
        const chatId = req.params.chatId;
        const b = req.body || {};
        const next = req.db.transaction(() => {
            const cur = readState(req.db, chatId);
            if (typeof b.enabled === 'boolean') cur.enabled = b.enabled;
            if (typeof b.presetId === 'string' && b.presetId.trim()) cur.presetId = b.presetId.trim();
            if (b.chaos !== undefined) cur.chaos = clampChaos(b.chaos);
            if (b.sceneNumber !== undefined) cur.sceneNumber = Math.max(1, Math.round(Number(b.sceneNumber) || 1));
            if (typeof b.sceneSummary === 'string') cur.sceneSummary = b.sceneSummary.slice(0, 1000);
            if (Array.isArray(b.characters)) cur.characters = b.characters.slice(0, 100).filter(c => c && typeof c === 'object').map(boundCharacter);
            if (Array.isArray(b.threads)) cur.threads = b.threads.slice(0, 100);
            writeState(req.db, chatId, cur);
            reportChat(req.db, chatId, ['state']);
            return cur;
        })();
        res.json({ state: next });
    });

    // ---- Before-send automatic Fate Analyzer + real d100 rolls
    router.post('/chats/:chatId/analyze', ctx.requireChat, async (req, res) => {
        const chatId = req.params.chatId;
        const text = String(req.body?.text || '').trim().slice(0, MAX_PLAYER_TEXT);
        if (!text) return res.json({ skipped: true });

        const state = readState(req.db, chatId);
        if (!state.enabled || setting(req.db, 'autoAnalyze') === false) return res.json({ skipped: true });

        const msgDigest = digestOf(text);
        const existing = findTurnForDigest(req.db, chatId, msgDigest);
        if (existing && !req.body?.force) return res.json({ turn: existing, cached: true });

        const presetData = getPresetData(req.db, state.presetId);
        const { text: historyText } = recentHistoryText(req.db, chatId, clampInt(setting(req.db, 'historyTurns'), 4, 30, 10));
        const maxQuestions = clampInt(setting(req.db, 'maxQuestions'), 1, 6, 3);

        const messages = buildAnalyzerMessages({
            state,
            historyText,
            playerMessage: text,
            maxQuestions,
            strictAntiBias: setting(req.db, 'strictAntiBias') !== false,
            customPrompt: setting(req.db, 'analyzerPrompt'),
            fence: ctx.prompt.fence,
        });

        let ans;
        try {
            ans = await ctx.llm.chat(req.db, {
                messages,
                profileSetting: 'analyzerProfileId',
                chatId,
                params: llmParams(req.db, { json: true }),
            });
        } catch (e) {
            return res.status(502).json({ error: e?.message || 'Analyzer model call failed' });
        }

        const analysis = parseAnalyzerOutput(ans.content, maxQuestions);
        const rolls = [];
        const events = [];
        const spawnedNpcs = [];

        for (const q of analysis.questions) {
            const r = rollFateQuestion(q, state.chaos, {
                fateChart: presetData.fateChart,
                eventTrigger: triggerMode(req.db),
                rng: cryptoRng,
            });
            rolls.push(r);
            if (r.randomEventTriggered && events.length < 2) {
                const ev = generateRandomEvent(state, presetData, { rng: cryptoRng });
                events.push(ev);
                for (const npc of ev.newNpcs || []) spawnedNpcs.push(npc);
            }
        }

        const turnData = {
            justification: analysis.justification,
            rolls,
            events,
            chaos: state.chaos,
        };

        req.db.transaction(() => {
            saveTurn(req.db, chatId, msgDigest, turnData, null);
            if (spawnedNpcs.length) {
                const cur = readState(req.db, chatId);
                cur.characters.push(...spawnedNpcs);
                writeState(req.db, chatId, cur);
            }
            if (rolls.length || events.length) {
                const rollSummary = rolls.map(r => `${r.outcome} (d100=${r.roll})`).join(', ');
                addLog(req.db, chatId, 'turn', {
                    rolls,
                    events,
                    summary: `${rollSummary}${events.length ? ` + ${events.length} Random Event` : ''}`,
                });
                reportChat(req.db, chatId, ['state', 'log']);
            }
        })();

        res.json({ turn: { msgDigest, ...turnData }, cached: false });
    });

    // ---- Manual Ask Fate
    router.post('/chats/:chatId/fate', ctx.requireChat, (req, res) => {
        const chatId = req.params.chatId;
        const question = String(req.body?.question || '').trim().slice(0, MAX_QUESTION);
        if (!question) return res.status(400).json({ error: 'Question is required' });
        const attach = req.body?.attachToNext !== false;
        const state = readState(req.db, chatId);
        const presetData = getPresetData(req.db, state.presetId);

        const roll = rollFateQuestion({ question, odds: req.body?.odds || '50/50' }, state.chaos, {
            fateChart: presetData.fateChart,
            eventTrigger: triggerMode(req.db),
            rng: cryptoRng,
        });
        let event = null;
        if (roll.randomEventTriggered) {
            event = generateRandomEvent(state, presetData, { rng: cryptoRng });
        }

        req.db.transaction(() => {
            const cur = readState(req.db, chatId);
            if (event?.newNpcs?.length) cur.characters.push(...event.newNpcs);
            if (attach) {
                const p = cur.pending || { rolls: [], events: [], sceneCheck: null };
                p.rolls.push(roll);
                if (event) p.events.push(event);
                cur.pending = p;
            }
            writeState(req.db, chatId, cur);
            addLog(req.db, chatId, 'fate', {
                roll, event,
                summary: `${roll.question} [${roll.odds}] -> ${roll.outcome} (d100=${roll.roll} vs ${roll.chance}%)`,
            });
            reportChat(req.db, chatId, ['state', 'log']);
        })();

        res.json({ roll, event });
    });

    // ---- Manual Random Event
    router.post('/chats/:chatId/event', ctx.requireChat, (req, res) => {
        const chatId = req.params.chatId;
        const attach = req.body?.attachToNext !== false;
        const state = readState(req.db, chatId);
        const presetData = getPresetData(req.db, state.presetId);
        const event = generateRandomEvent(state, presetData, { rng: cryptoRng });

        req.db.transaction(() => {
            const cur = readState(req.db, chatId);
            if (event.newNpcs?.length) cur.characters.push(...event.newNpcs);
            if (attach) {
                const p = cur.pending || { rolls: [], events: [], sceneCheck: null };
                p.events.push(event);
                cur.pending = p;
            }
            writeState(req.db, chatId, cur);
            addLog(req.db, chatId, 'event', {
                event,
                summary: `${event.focus}: ${event.action} + ${event.subject}`,
            });
            reportChat(req.db, chatId, ['state', 'log']);
        })();

        res.json({ event });
    });

    // ---- New Scene Check (Mythic 2e: 1d10 vs Chaos -> Expected / Altered / Interrupted)
    router.post('/chats/:chatId/scene-check', ctx.requireChat, (req, res) => {
        const chatId = req.params.chatId;
        const attach = req.body?.attachToNext !== false;
        const state = readState(req.db, chatId);
        const presetData = getPresetData(req.db, state.presetId);
        const check = rollSceneCheck(state.chaos, state, presetData, { rng: cryptoRng });

        const nextState = req.db.transaction(() => {
            const cur = readState(req.db, chatId);
            cur.sceneNumber = (cur.sceneNumber || 1) + 1;
            if (check.event?.newNpcs?.length) cur.characters.push(...check.event.newNpcs);
            if (attach && check.kind !== 'expected') {
                const p = cur.pending || { rolls: [], events: [], sceneCheck: null };
                p.sceneCheck = check;
                if (check.event) p.events.push(check.event);
                cur.pending = p;
            }
            writeState(req.db, chatId, cur);
            addLog(req.db, chatId, 'scene', {
                sceneNumber: cur.sceneNumber,
                check,
                summary: `Scene #${cur.sceneNumber}: ${check.kind.toUpperCase()} (d10=${check.roll} vs Chaos ${check.chaos})`,
            });
            reportChat(req.db, chatId, ['state', 'log']);
            return cur;
        })();

        res.json({ check, state: nextState });
    });

    // ---- Detail / Meaning Roll
    router.post('/chats/:chatId/meaning', ctx.requireChat, (req, res) => {
        const chatId = req.params.chatId;
        const state = readState(req.db, chatId);
        const presetData = getPresetData(req.db, state.presetId);
        const meaning = rollMeaning(presetData.eventGeneration, cryptoRng);
        req.db.transaction(() => {
            addLog(req.db, chatId, 'meaning', {
                meaning,
                summary: `Meaning: ${meaning.action} + ${meaning.subject} (${meaning.descriptor})`,
            });
            reportChat(req.db, chatId, ['log']);
        })();
        res.json({ meaning });
    });

    // ---- Roll UNE NPC
    router.post('/chats/:chatId/une', ctx.requireChat, (req, res) => {
        const chatId = req.params.chatId;
        const state = readState(req.db, chatId);
        const presetData = getPresetData(req.db, state.presetId);
        const une = generateUneNpc(presetData.une, { rng: cryptoRng });
        const name = String(req.body?.name || '').trim() || `${une.modifier} ${une.noun}`;
        const type = String(req.body?.type || 'NPC').trim();
        const npc = {
            id: `npc_${crypto.randomBytes(4).toString('hex')}`,
            name,
            type,
            notes: String(req.body?.notes || '').trim(),
            une,
            profileSource: 'rolled',
            active: true,
        };
        if (req.body?.add !== false) {
            req.db.transaction(() => {
                const cur = readState(req.db, chatId);
                cur.characters.push(npc);
                writeState(req.db, chatId, cur);
                addLog(req.db, chatId, 'une', {
                    npc,
                    summary: `Rolled UNE NPC: ${npc.name} (${une.motivation_verb} ${une.motivation_noun})`,
                });
                reportChat(req.db, chatId, ['state', 'log']);
            })();
        }
        res.json({ npc });
    });

    // ---- One tracked character's profile: roll fresh UNE dice, or have the model describe them from the story
    function updateNpc(db, chatId, npcId, patch, summary) {
        return db.transaction(() => {
            const cur = readState(db, chatId);
            const npc = cur.characters.find(c => c.id === npcId);
            if (!npc) return null;
            Object.assign(npc, patch);
            writeState(db, chatId, cur);
            addLog(db, chatId, 'une', { npc, summary: summary(npc) });
            reportChat(db, chatId, ['state', 'log']);
            return npc;
        })();
    }

    router.post('/chats/:chatId/une/:npcId/reroll', ctx.requireChat, (req, res) => {
        const { chatId, npcId } = req.params;
        const presetData = getPresetData(req.db, readState(req.db, chatId).presetId);
        const npc = updateNpc(req.db, chatId, npcId, { une: generateUneNpc(presetData.une, { rng: cryptoRng }), profileSource: 'rolled' },
            (n) => `Rolled UNE traits for ${n.name}: ${n.une.modifier} ${n.une.noun}`);
        if (!npc) return res.status(404).json({ error: 'NPC not found in this chat' });
        res.json({ npc });
    });

    router.post('/chats/:chatId/une/:npcId/describe', ctx.requireChat, async (req, res) => {
        const { chatId, npcId } = req.params;
        const character = readState(req.db, chatId).characters.find(c => c.id === npcId);
        if (!character) return res.status(404).json({ error: 'NPC not found in this chat' });
        const { text: historyText, chat } = recentHistoryText(req.db, chatId, clampInt(setting(req.db, 'historyTurns'), 4, 30, 10));
        let ans;
        try {
            ans = await ctx.llm.chat(req.db, {
                messages: buildProfileMessages({ character, historyText, charName: chat?.charName, userName: chat?.userName, fence: ctx.prompt.fence }),
                profileSetting: 'directorProfileId',
                chatId,
                params: llmParams(req.db, { json: true }),
            });
        } catch (e) {
            return res.status(502).json({ error: e?.message || 'Profile model call failed' });
        }
        const profile = cleanProfile(extractJson(ans.content));
        if (!profile) return res.status(502).json({ error: 'The model did not return a usable profile (needs modifier, noun and a motivation)' });
        const npc = updateNpc(req.db, chatId, npcId, { une: profile, profileSource: 'written' },
            (n) => `Described ${n.name} from the story: ${profile.modifier} ${profile.noun}`);
        if (!npc) return res.status(404).json({ error: 'NPC was removed meanwhile' });
        res.json({ npc });
    });

    // ---- Initialize Scene from Chat History via LLM
    router.post('/chats/:chatId/init-scene', ctx.requireChat, async (req, res) => {
        const chatId = req.params.chatId;
        const state = readState(req.db, chatId);
        const presetData = getPresetData(req.db, state.presetId);
        const { text: historyText, chat } = recentHistoryText(req.db, chatId, 16);
        const messages = buildInitSceneMessages({
            historyText,
            charName: chat?.charName,
            userName: chat?.userName,
            fence: ctx.prompt.fence,
        });

        let ans;
        try {
            ans = await ctx.llm.chat(req.db, {
                messages,
                profileSetting: 'directorProfileId',
                chatId,
                params: llmParams(req.db, { json: true }),
            });
        } catch (e) {
            return res.status(502).json({ error: e?.message || 'Scene initializer model call failed' });
        }

        const obj = extractJson(ans.content);
        if (!obj) return res.status(502).json({ error: 'Model returned invalid JSON for initial scene' });

        const next = req.db.transaction(() => {
            const cur = readState(req.db, chatId);
            cur.enabled = true;
            if (obj.chaos_rank != null) cur.chaos = clampChaos(obj.chaos_rank);
            if (typeof obj.scene_summary === 'string') cur.sceneSummary = obj.scene_summary.trim().slice(0, 500);
            if (Array.isArray(obj.characters)) {
                cur.characters = cleanCharacterList(obj.characters.slice(0, 20)).map(c => ({
                    id: `npc_${crypto.randomBytes(4).toString('hex')}`,
                    name: c.name,
                    type: c.type,
                    notes: c.notes,
                    ...profileFor(c, presetData),
                    active: true,
                }));
            }
            if (Array.isArray(obj.threads)) {
                cur.threads = obj.threads.slice(0, 15).map(t => ({
                    id: `th_${crypto.randomBytes(4).toString('hex')}`,
                    title: String(typeof t === 'string' ? t : t?.title || '').trim().slice(0, 140),
                    status: 'active',
                })).filter(t => t.title);
            }
            writeState(req.db, chatId, cur);
            addLog(req.db, chatId, 'init', {
                summary: `Initialized Scene #${cur.sceneNumber} (Chaos ${cur.chaos}, ${cur.characters.length} chars, ${cur.threads.length} threads)`,
            });
            reportChat(req.db, chatId, ['state', 'log']);
            return cur;
        })();

        res.json({ state: next });
    });

    // ---- Manual Scene Director trigger
    router.post('/chats/:chatId/director', ctx.requireChat, (req, res) => {
        const chatId = req.params.chatId;
        const job = queueDirector(req.db, chatId, { force: true });
        res.json({ queued: true, jobId: job?.id ?? null });
    });

    // ---- Swipe / regenerate sync: the campaign follows the reply that is shown.
    // Each reply text has its own snapshot (keyed by seq + digest of the shown text). Picking an
    // alternate restores that alternate's snapshot; a newly generated one starts from the state before
    // the reply (the snapshot of an earlier message) and gets its own Scene Director pass.
    router.post('/chats/:chatId/swipe-sync', ctx.requireChat, (req, res) => {
        const chatId = req.params.chatId;
        const state = readState(req.db, chatId);
        if (!state.enabled) return res.json({ synced: false, reason: 'disabled' });
        const history = ctx.prompt.read(req.db, chatId)?.history || [];
        const last = history[history.length - 1];
        const want = Number.isInteger(req.body?.seq) ? req.body.seq : null;
        if (!last || last.msg?.is_user || (want !== null && last.seq !== want)) {
            return res.json({ synced: false, reason: 'not-latest-reply' });
        }
        const digest = digestOf(shownText(last.msg));
        const own = snapshotFor(req.db, chatId, last.seq, digest);
        const base = own || snapshotBefore(req.db, chatId, last.seq);
        if (!base) return res.json({ synced: false, reason: 'no-snapshot' });
        const needsDirector = directorWanted(req.db) && (!own || own.directed === false);
        const next = req.db.transaction(() => {
            const cur = applySnapshot(readState(req.db, chatId), base);
            writeState(req.db, chatId, cur);
            if (!own) saveSnapshot(req.db, chatId, last.seq, digest, cur, directorWanted(req.db) ? { directed: false } : {});
            addLog(req.db, chatId, 'swipe', {
                summary: own
                    ? `Reply #${last.seq} alternate shown: campaign restored (Chaos ${cur.chaos})`
                    : `New reply #${last.seq}: campaign reset to before the reply (Chaos ${cur.chaos})`,
            }, last.seq);
            reportChat(req.db, chatId, ['state', 'log']);
            return cur;
        })();
        const job = needsDirector ? queueDirector(req.db, chatId) : null;
        res.json({ synced: true, restored: own ? 'alternate' : 'before-reply', directorQueued: !!job, state: next });
    });

    // ---- Clear pending manual rolls
    router.delete('/chats/:chatId/pending', ctx.requireChat, (req, res) => {
        const chatId = req.params.chatId;
        req.db.transaction(() => {
            const cur = readState(req.db, chatId);
            cur.pending = null;
            writeState(req.db, chatId, cur);
            reportChat(req.db, chatId, ['state']);
        })();
        res.json({ ok: true });
    });

    // ---- Time-travel: Oracle state & rolls at a specific message seq
    router.get('/chats/:chatId/messages/:seq', ctx.requireChat, (req, res) => {
        const chatId = req.params.chatId;
        const seq = Number.parseInt(req.params.seq, 10);
        if (!Number.isFinite(seq) || seq < 0) return res.status(400).json({ error: 'Invalid seq' });
        const snap = req.db.prepare('SELECT seq, state, created_at FROM x_mythic_oracle_snapshots WHERE chat_id = ? AND seq <= ? AND digest != ? ORDER BY seq DESC, created_at DESC LIMIT 1')
            .get(chatId, seq, BEFORE_REPLY);
        const turn = req.db.prepare('SELECT id, msg_digest, seq, data, created_at FROM x_mythic_oracle_turns WHERE chat_id = ? AND seq = ? ORDER BY id DESC LIMIT 1')
            .get(chatId, seq);
        res.json({
            seq,
            snapshot: snap ? { seq: snap.seq, at: snap.created_at, state: safeJson(snap.state, null) } : null,
            turn: turn ? { id: turn.id, seq: turn.seq, ...safeJson(turn.data, {}) } : null,
        });
    });
}
