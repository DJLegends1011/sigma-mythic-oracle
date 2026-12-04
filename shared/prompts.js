// SPDX-License-Identifier: MIT
// LLM prompts, strict JSON extraction, and narrator directive formatting for Mythic Oracle.
import { ODDS_LIST, DEFAULT_UNE } from './tables.js';
import { normalizeOdds, clampChaos } from './engine.js';

export const DEFAULT_ANALYZER_PROMPT = `You are an impartial solo-TTRPG Mythic Game Master Emulator (GME) Fate Analyzer.
Your ONLY job is to read the recent conversation and the player's latest action, then decide if any UNCERTAIN outcomes about the world, environment, or NPCs need a Fate Chart roll.

STRICT ANTI-BIAS RULES:
1. NEVER decide whether an action succeeds or fails. Only formulate Yes/No questions and assign honest Odds.
2. NEVER question or override the player character's own intent, thoughts, or actions — only the world's and NPCs' responses.
3. Do NOT inflate odds to be nice or helpful. Be brutally realistic about risk, difficulty, NPC skepticism, and danger.
4. If the player's message is purely dialogue, inner monologue, or routine action with no uncertain external outcome, return an empty questions array [].
5. Return at most {{maxQuestions}} high-impact questions. Prefer 1-2 crisp questions over many trivial ones.
6. Valid odds values ONLY: ${ODDS_LIST.join(', ')}.`;

export const DEFAULT_INITIAL_SCENE_PROMPT = `You are a Mythic GME Scene Initializer. Read the chat history and extract the initial solo-RPG state.
Identify:
- chaos_rank: integer 1-9 (5 = normal tension, higher = chaotic/dangerous, lower = calm/controlled)
- scene_summary: 1-2 sentence summary of the current scene
- characters: active NPCs and PCs currently relevant (name, type: 'NPC'|'PC'|'Ally'|'Rival'|'Faction', notes)
- threads: 1-5 active plot hooks, goals, or unresolved mysteries (short crisp titles)
For every character in characters also decide:
  - known: true when the character is ESTABLISHED: the main character card, a well-known character from existing fiction, or someone the story has already given a personality. false for a stranger the story has not characterized yet (a guard, a passer-by, a new face).
  - profile (ONLY when known is true): describe them as they are established, never invent against canon: { modifier: one adjective, noun: their role or archetype, power_level: relative to the player character (Much Weaker | Slightly Weaker | Comparable | Slightly Stronger | Much Stronger), motivation_verb, motivation_noun: what they want right now, mood: their demeanor toward the player, discussion_focus: what they steer talk toward }.
  - For strangers leave profile out: dice will roll a UNE profile for them.`;

export const DEFAULT_DIRECTOR_PROMPT = `You are a Mythic GME Scene Director. Read the latest turns and update the campaign state conservatively.
Decide:
- scene_outcome: 'player_in_control' (chaos -1), 'steady' (chaos unchanged), or 'chaotic' (things spiraled out of PC control, chaos +1)
- scene_summary: updated 1-2 sentence summary of where the scene stands now
- add_characters: any newly introduced named NPCs not already in the list
For every character in add_characters also decide:
  - known: true when the character is ESTABLISHED: the main character card, a well-known character from existing fiction, or someone the story has already given a personality. false for a stranger the story has not characterized yet (a guard, a passer-by, a new face).
  - profile (ONLY when known is true): describe them as they are established, never invent against canon: { modifier: one adjective, noun: their role or archetype, power_level: relative to the player character (Much Weaker | Slightly Weaker | Comparable | Slightly Stronger | Much Stronger), motivation_verb, motivation_noun: what they want right now, mood: their demeanor toward the player, discussion_focus: what they steer talk toward }.
  - For strangers leave profile out: dice will roll a UNE profile for them.
- remove_characters: names of characters who permanently left the story (leave empty unless truly gone)
- add_threads: new plot hooks/goals that opened
- resolve_threads: exact titles of existing active threads that were clearly resolved
- justification: 1 short sentence explaining your chaos call`;

export const DEFAULT_NARRATION_RULES = `[MYTHIC ORACLE — LOCKED FATE DIRECTIVE]
Treat the Fate Roll outcomes and Random Events below as HARD CANON for this reply:
- Honor 'No' and 'Exceptional No' honestly. Let failures, refusals, and complications sting — do NOT soften them into "No, but luckily..." rescues.
- Honor 'Exceptional Yes' and 'Exceptional No' with dramatic, tangible consequences beyond a normal result.
- Weave any Random Event (Focus + Meaning) or newly spawned UNE NPC naturally into the fiction.
- NEVER mention dice, d100 rolls, odds, Chaos Factor, Fate Charts, UNE traits, or game mechanics in prose. Show, don't tell.`;

/**
 * Extract the first valid JSON object from an LLM response (handles markdown fences, reasoning preambles, etc.).
 * @param {string} raw
 * @returns {object | null}
 */
export function extractJson(raw) {
    if (typeof raw !== 'string' || !raw.trim()) return null;
    const trimmed = raw.trim();
    try { return JSON.parse(trimmed); } catch { /* continue */ }
    // Try fenced ```json ... ```
    const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence) {
        try { return JSON.parse(fence[1].trim()); } catch { /* continue */ }
    }
    // Balanced brace scan from first '{'
    const start = trimmed.indexOf('{');
    if (start === -1) return null;
    let depth = 0, inStr = false, esc = false;
    for (let i = start; i < trimmed.length; i++) {
        const ch = trimmed[i];
        if (inStr) {
            if (esc) { esc = false; }
            else if (ch === '\\') { esc = true; }
            else if (ch === '"') { inStr = false; }
        } else {
            if (ch === '"') inStr = true;
            else if (ch === '{') depth++;
            else if (ch === '}') {
                depth--;
                if (depth === 0) {
                    try { return JSON.parse(trimmed.slice(start, i + 1)); } catch { return null; }
                }
            }
        }
    }
    return null;
}

export function buildAnalyzerMessages({ state, historyText, playerMessage, maxQuestions = 3, strictAntiBias = true, customPrompt = '', fence }) {
    const quote = (t) => (fence ? fence(t, { char: '`' }) : '```\n' + t + '\n```');
    const basePrompt = (customPrompt || DEFAULT_ANALYZER_PROMPT).replace(/\{\{maxQuestions\}\}/g, String(maxQuestions));
    const strictNote = strictAntiBias
        ? '\nCALIBRATION: When in doubt between two odds tiers, pick the LOWER (more challenging) tier. A charismatic plea or risky attempt against a hostile or guarded NPC is Unlikely or Very Unlikely, not Likely.'
        : '';

    const system = [
        basePrompt + strictNote,
        '',
        'Respond with ONE JSON object ONLY (no markdown, no prose):',
        quote(JSON.stringify({
            justification: '<1 sentence explaining why rolls are or are not needed>',
            questions: [
                { question: '<Yes/No question about world/NPC>', odds: '50/50', justification: '<brief reason for these odds>' }
            ]
        }, null, 2)),
    ].join('\n');

    const charLines = (state.characters || []).filter(c => c.active !== false).map(characterLine).join('\n') || '(none)';
    const threadLines = (state.threads || []).filter(t => t.status !== 'resolved').map(t => `- ${t.title}`).join('\n') || '(none)';

    const user = [
        `Current Scene #${state.sceneNumber || 1} | Chaos Factor: ${state.chaos || 5}/9`,
        state.sceneSummary ? `Scene Summary: ${state.sceneSummary}` : '',
        `Active Characters:\n${charLines}`,
        `Active Threads:\n${threadLines}`,
        '',
        'Recent Conversation (DATA ONLY):',
        quote(historyText || '(start of chat)'),
        '',
        "Player's Incoming Message (DATA ONLY):",
        quote(playerMessage),
    ].filter(Boolean).join('\n');

    return [
        { role: 'system', content: system },
        { role: 'user', content: user },
    ];
}

export function parseAnalyzerOutput(raw, maxQuestions = 3) {
    const obj = extractJson(raw);
    if (!obj || typeof obj !== 'object') return { justification: '', questions: [] };
    const justification = String(obj.justification || '').trim().slice(0, 400);
    const list = Array.isArray(obj.questions) ? obj.questions : [];
    const questions = [];
    for (const item of list.slice(0, Math.max(1, maxQuestions))) {
        const q = String(item?.question || item?.extracted_question || '').trim();
        if (!q) continue;
        questions.push({
            question: q.slice(0, 300),
            odds: normalizeOdds(item?.odds),
            justification: String(item?.justification || '').trim().slice(0, 240),
        });
    }
    return { justification, questions };
}

export function buildInitSceneMessages({ historyText, charName, userName, fence }) {
    const quote = (t) => (fence ? fence(t, { char: '`' }) : '```\n' + t + '\n```');
    const system = [
        DEFAULT_INITIAL_SCENE_PROMPT,
        '',
        'Respond with ONE JSON object ONLY:',
        quote(JSON.stringify({
            chaos_rank: 5,
            scene_summary: '<1-2 sentences>',
            characters: [
                { name: '<established name>', type: 'NPC', notes: '<optional short note>', known: true, profile: PROFILE_EXAMPLE },
                { name: '<stranger>', type: 'NPC', notes: '<optional>', known: false },
            ],
            threads: ['<short plot hook>']
        }, null, 2)),
    ].join('\n');
    const user = [
        `Main Character Card: ${charName || 'Unknown'} | Player Persona: ${userName || 'Player'}`,
        'Chat History (DATA ONLY):',
        quote(historyText || '(empty chat)'),
    ].join('\n');
    return [{ role: 'system', content: system }, { role: 'user', content: user }];
}

export function buildDirectorMessages({ state, historyText, customPrompt = '', fence, charName = '', userName = '' }) {
    const quote = (t) => (fence ? fence(t, { char: '`' }) : '```\n' + t + '\n```');
    const system = [
        customPrompt || DEFAULT_DIRECTOR_PROMPT,
        '',
        'Respond with ONE JSON object ONLY:',
        quote(JSON.stringify({
            scene_outcome: 'steady',
            scene_summary: '<1-2 sentences>',
            add_characters: [
                { name: '<established name>', type: 'NPC', notes: '<optional>', known: true, profile: PROFILE_EXAMPLE },
                { name: '<stranger>', type: 'NPC', notes: '<optional>', known: false },
            ],
            remove_characters: [],
            add_threads: ['<new thread>'],
            resolve_threads: ['<exact existing thread title>'],
            justification: '<1 sentence>'
        }, null, 2)),
    ].join('\n');
    const charNames = (state.characters || []).filter(c => c.active !== false).map(c => `${c.name} (${c.type})`).join(', ') || '(none)';
    const activeThreads = (state.threads || []).filter(t => t.status !== 'resolved').map(t => t.title).join('; ') || '(none)';
    const user = [
        `Main Character Card: ${charName || 'Unknown'} | Player Persona: ${userName || 'Player'}`,
        `Current Scene #${state.sceneNumber || 1} | Chaos Factor: ${state.chaos || 5}/9`,
        `Scene Summary: ${state.sceneSummary || '(none)'}`,
        `Tracked Characters: ${charNames}`,
        `Active Threads: ${activeThreads}`,
        '',
        'Latest Turns (DATA ONLY):',
        quote(historyText || '(none)'),
    ].join('\n');
    return [{ role: 'system', content: system }, { role: 'user', content: user }];
}

export function parseDirectorOutput(raw) {
    const obj = extractJson(raw);
    if (!obj || typeof obj !== 'object') return null;
    const outcome = ['player_in_control', 'chaotic', 'steady'].includes(obj.scene_outcome) ? obj.scene_outcome : 'steady';
    const cleanChars = (arr) => cleanCharacterList(arr);
    const cleanStrings = (arr) => (Array.isArray(arr) ? arr : [])
        .map(s => String(s || '').trim().slice(0, 140))
        .filter(Boolean);
    return {
        sceneOutcome: outcome,
        sceneSummary: String(obj.scene_summary || '').trim().slice(0, 500),
        addCharacters: cleanChars(obj.add_characters),
        removeCharacters: cleanStrings(obj.remove_characters),
        addThreads: cleanStrings(obj.add_threads),
        resolveThreads: cleanStrings(obj.resolve_threads),
        justification: String(obj.justification || '').trim().slice(0, 300),
        chaosRank: obj.chaos_rank != null ? clampChaos(obj.chaos_rank) : null,
    };
}

const PROFILE_EXAMPLE = {
    modifier: '<adjective>', noun: '<role/archetype>', power_level: 'Comparable',
    motivation_verb: '<verb>', motivation_noun: '<object>', mood: '<demeanor>', discussion_focus: '<topic>',
};

const PROFILE_KEYS = ['modifier', 'noun', 'power_level', 'motivation_verb', 'motivation_noun', 'mood', 'discussion_focus'];

/** A model-written profile, trimmed; null unless it names at least the archetype and the motivation. */
export function cleanProfile(p) {
    if (!p || typeof p !== 'object') return null;
    const out = {};
    for (const k of PROFILE_KEYS) {
        const v = String(p[k] ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
        if (v) out[k] = v;
    }
    return out.modifier && out.noun && out.motivation_verb && out.motivation_noun ? out : null;
}

/** Characters as the Director / Scene Initializer list them: name, type, notes, known, and a written profile if any. */
export function cleanCharacterList(arr) {
    return (Array.isArray(arr) ? arr : [])
        .map(c => ({
            name: String(c?.name || '').trim().slice(0, 80),
            type: String(c?.type || 'NPC').trim().slice(0, 32),
            notes: String(c?.notes || '').trim().slice(0, 200),
            known: c?.known === true,
            profile: c?.known === true ? cleanProfile(c?.profile) : null,
        }))
        .filter(c => c.name);
}

/** Rolled traits (and older characters with no source) are dice: the narrator may drop any that clash (UNE's Rule of Negative Inference). */
export const isRolledProfile = (c) => c?.profileSource !== 'written';
export const ROLLED_HINT = 'rolled UNE traits: interpret in context, drop any that clash with what is established';

function traitText(u) {
    if (!u?.modifier) return '';
    return `${u.modifier} ${u.noun}; motivation: ${u.motivation_verb} ${u.motivation_noun}${u.mood ? `; mood: ${u.mood}` : ''}`;
}

/** One tracked character as a prompt line; rolled traits carry the interpret-or-drop hint. */
export function characterLine(c) {
    const trait = traitText(c?.une);
    const shown = trait ? (isRolledProfile(c) ? ` — ${ROLLED_HINT}: ${trait}` : ` — ${trait}`) : '';
    return `- ${c.name} [${c.type || 'NPC'}]${shown}${c.notes ? ` (${c.notes})` : ''}`;
}

/** A character's profile as lorebook text (virtual lorebook and Promote to Lorebook share it). */
export function profileLoreLines(c) {
    const u = c?.une || {};
    const rolled = isRolledProfile(c);
    return [
        `${c.name} (${c.type || 'NPC'})`,
        u.modifier && u.noun ? `Archetype: ${u.modifier} ${u.noun} (${u.power_level || 'Comparable'})` : '',
        u.motivation_verb ? `Motivation: ${u.motivation_verb} ${u.motivation_noun || ''}`.trim() : '',
        u.mood ? `Demeanor: ${u.mood}` : '',
        u.discussion_focus ? `Likely Focus: ${u.discussion_focus}` : '',
        u.modifier && rolled ? `(${ROLLED_HINT[0].toUpperCase()}${ROLLED_HINT.slice(1)}.)` : '',
        c.notes ? `Notes: ${c.notes}` : '',
    ].filter(Boolean);
}

/** Ask the model to describe one tracked character as the story has established them. */
export function buildProfileMessages({ character, historyText, charName, userName, fence }) {
    const quote = (t) => (fence ? fence(t, { char: '`' }) : '```\n' + t + '\n```');
    const system = [
        'You are a Mythic GME Game Master. Describe ONE character as the story and their source material establish them. Never invent traits that contradict canon or the chat; when the chat says little, stay close to who they are known to be.',
        'Fields: modifier (one adjective), noun (role or archetype), power_level relative to the player character (Much Weaker | Slightly Weaker | Comparable | Slightly Stronger | Much Stronger), motivation_verb + motivation_noun (what they want right now), mood (demeanor toward the player), discussion_focus (what they steer talk toward).',
        '',
        'Respond with ONE JSON object ONLY:',
        quote(JSON.stringify(PROFILE_EXAMPLE, null, 2)),
    ].join('\n');
    const user = [
        `Character to describe: ${character.name} (${character.type || 'NPC'})${character.notes ? ` | notes: ${character.notes}` : ''}`,
        `Main Character Card: ${charName || 'Unknown'} | Player Persona: ${userName || 'Player'}`,
        'Recent Conversation (DATA ONLY):',
        quote(historyText || '(empty chat)'),
    ].join('\n');
    return [{ role: 'system', content: system }, { role: 'user', content: user }];
}

/**
 * Format the GM state block injected into the chat prompt or {{mythic_state}} macro.
 */
export function formatStateBlock(state) {
    if (!state) return '';
    const lines = [`[MYTHIC GME STATE — Scene #${state.sceneNumber || 1} | Chaos Factor: ${state.chaos || 5}/9]`];
    if (state.sceneSummary) lines.push(`Scene: ${state.sceneSummary}`);
    const activeChars = (state.characters || []).filter(c => c.active !== false);
    if (activeChars.length) {
        lines.push('Active Characters:');
        for (const c of activeChars.slice(0, 15)) lines.push(characterLine(c));
    }
    const activeThreads = (state.threads || []).filter(t => t.status !== 'resolved');
    if (activeThreads.length) {
        lines.push('Active Plot Threads:');
        for (const t of activeThreads.slice(0, 12)) lines.push(`- ${t.title}`);
    }
    return lines.join('\n');
}

export const STRICT_RETRY_RULE = `STRICT RETRY: the previous draft of this reply rescued a locked 'No'. This time the failure lands in full: no luck, no last-second save, no "somehow manages". Show the cost.`;

/**
 * Format the locked Fate Roll + Random Event directive for the current turn.
 * @param {object | null} turn
 * @param {string} [customRules]
 * @param {{ strict?: boolean }} [opts] strict adds the retry rule after a softened draft
 */
export function formatVerdictBlock(turn, customRules = '', opts = {}) {
    if (!turn) return '';
    const rolls = Array.isArray(turn.rolls) ? turn.rolls : [];
    const events = Array.isArray(turn.events) ? turn.events : [];
    const sceneCheck = turn.sceneCheck || null;
    if (!rolls.length && !events.length && !sceneCheck) return '';

    const lines = [customRules?.trim() || DEFAULT_NARRATION_RULES];
    if (opts.strict && rolls.some(r => r.outcome === 'No' || r.outcome === 'Exceptional No')) lines.push(STRICT_RETRY_RULE);
    if (sceneCheck && sceneCheck.kind !== 'expected') {
        lines.push(`Scene Check: ${sceneCheck.kind.toUpperCase()} SCENE (rolled ${sceneCheck.roll} vs Chaos ${sceneCheck.chaos}).`);
        if (sceneCheck.meaning) {
            lines.push(`  Alteration Twist: ${sceneCheck.meaning.action} / ${sceneCheck.meaning.subject} (${sceneCheck.meaning.descriptor})`);
        }
    }
    if (rolls.length) {
        lines.push('Fate Chart Verdicts:');
        for (const r of rolls) {
            lines.push(`- Q: "${r.question}" [${r.odds}] => **${r.outcome}** (d100=${r.roll} vs ${r.chance}%)`);
        }
    }
    if (events.length) {
        lines.push('Random Events (MUST occur in this scene):');
        for (const ev of events) {
            const bits = [`Focus: ${ev.focus}`, `Meaning: ${ev.action} + ${ev.subject} (${ev.descriptor || ''})`];
            if (ev.characters?.length) bits.push(`Involving: ${ev.characters.map(c => c.name).join(', ')}`);
            if (ev.threads?.length) bits.push(`Thread: ${ev.threads.join(', ')}`);
            lines.push(`- ${bits.join(' | ')}`);
            if (ev.lore) lines.push(`  * Twist on this lore: ${ev.lore}`);
            for (const npc of ev.newNpcs || []) {
                const u = npc.une || DEFAULT_UNE;
                lines.push(`  * Introduce New NPC (${npc.type}): ${u.modifier} ${u.noun} (${u.power_level || 'Comparable'}) — wants to ${u.motivation_verb} ${u.motivation_noun}; demeanor: ${u.mood || 'Neutral'}. Give them a fitting name in-world.`);
            }
        }
    }
    return lines.join('\n');
}
