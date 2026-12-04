// SPDX-License-Identifier: MIT
// Pure Mythic GME 2e + UNE engine. Zero external dependencies, works identically in Node and browser.
import { DEFAULT_FATE_CHART, DEFAULT_EVENT_GENERATION, DEFAULT_UNE, BUILTIN_PRESETS, ODDS_LIST } from './tables.js';
import { parseExpr, evalExpr } from './expr.js';

/**
 * Default RNG returning a float in [0, 1). In Node, callers can inject crypto-backed RNG.
 * @returns {number}
 */
export function defaultRng() {
    if (typeof globalThis.crypto?.getRandomValues === 'function') {
        const buf = new Uint32Array(1);
        globalThis.crypto.getRandomValues(buf);
        return buf[0] / 0x100000000;
    }
    return Math.random();
}

export const rollDie = (sides, rng = defaultRng) => Math.floor(rng() * sides) + 1;
export const rollD100 = (rng = defaultRng) => rollDie(100, rng);
export const rollD10 = (rng = defaultRng) => rollDie(10, rng);
export const pick = (list, rng = defaultRng) => (Array.isArray(list) && list.length ? list[Math.floor(rng() * list.length)] : '');
export const clampChaos = (n) => Math.min(9, Math.max(1, Math.round(Number(n) || 5)));

/**
 * Normalize an odds string from an LLM or user to a valid Mythic Odds key.
 * @param {string} raw
 * @returns {string}
 */
export function normalizeOdds(raw) {
    if (typeof raw !== 'string') return '50/50';
    const clean = raw.trim().toLowerCase();
    for (const o of ODDS_LIST) {
        if (o.toLowerCase() === clean) return o;
    }
    if (clean.includes('impossible')) return 'Impossible';
    if (clean.includes('no way')) return 'No Way';
    if (clean.includes('very unlikely')) return 'Very Unlikely';
    if (clean.includes('unlikely')) return 'Unlikely';
    if (clean.includes('somewhat')) return 'Somewhat Likely';
    if (clean.includes('very likely')) return 'Very Likely';
    if (clean.includes('near sure')) return 'Near Sure Thing';
    if (clean.includes('sure thing')) return 'A Sure Thing';
    if (clean.includes('has to')) return 'Has to be';
    if (clean.includes('likely')) return 'Likely';
    return '50/50';
}

/**
 * Resolve a preset object (by id or custom data), always falling back cleanly to DEFAULT tables.
 * @param {object | null} presetData
 */
export function resolvePresetData(presetData) {
    const d = presetData && typeof presetData === 'object' ? presetData : {};
    return {
        fateChart: d.fateChart && typeof d.fateChart === 'object' ? d.fateChart : DEFAULT_FATE_CHART,
        eventGeneration: {
            focuses: Array.isArray(d.eventGeneration?.focuses) && d.eventGeneration.focuses.length ? d.eventGeneration.focuses : DEFAULT_EVENT_GENERATION.focuses,
            actions: Array.isArray(d.eventGeneration?.actions) && d.eventGeneration.actions.length ? d.eventGeneration.actions : DEFAULT_EVENT_GENERATION.actions,
            subjects: Array.isArray(d.eventGeneration?.subjects) && d.eventGeneration.subjects.length ? d.eventGeneration.subjects : DEFAULT_EVENT_GENERATION.subjects,
            descriptors: Array.isArray(d.eventGeneration?.descriptors) && d.eventGeneration.descriptors.length ? d.eventGeneration.descriptors : DEFAULT_EVENT_GENERATION.descriptors,
        },
        une: {
            modifiers: Array.isArray(d.une?.modifiers) && d.une.modifiers.length ? d.une.modifiers : DEFAULT_UNE.modifiers,
            nouns: Array.isArray(d.une?.nouns) && d.une.nouns.length ? d.une.nouns : DEFAULT_UNE.nouns,
            power_levels: Array.isArray(d.une?.power_levels) && d.une.power_levels.length ? d.une.power_levels : DEFAULT_UNE.power_levels,
            motivation_verbs: Array.isArray(d.une?.motivation_verbs) && d.une.motivation_verbs.length ? d.une.motivation_verbs : DEFAULT_UNE.motivation_verbs,
            motivation_nouns: Array.isArray(d.une?.motivation_nouns) && d.une.motivation_nouns.length ? d.une.motivation_nouns : DEFAULT_UNE.motivation_nouns,
            moods: Array.isArray(d.une?.moods) && d.une.moods.length ? d.une.moods : DEFAULT_UNE.moods,
            discussion_focuses: Array.isArray(d.une?.discussion_focuses) && d.une.discussion_focuses.length ? d.une.discussion_focuses : DEFAULT_UNE.discussion_focuses,
        },
        characterTypes: Array.isArray(d.characterTypes) && d.characterTypes.length ? d.characterTypes : ['NPC', 'PC', 'Ally', 'Rival', 'Faction'],
    };
}

/**
 * Validate a custom preset JSON (compatible with both Sigma Mythic Oracle and NeoTavern Mythic Agents presets).
 * @param {unknown} raw
 * @returns {{ ok: true, preset: { name: string, description: string, data: object } } | { ok: false, error: string }}
 */
export function validatePreset(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'Preset must be a JSON object' };
    const name = String(raw.name || '').trim();
    if (!name || name.length > 64) return { ok: false, error: 'Preset needs a name (1-64 characters)' };
    const data = raw.data && typeof raw.data === 'object' ? raw.data : raw;
    if (data.eventGeneration?.focuses) {
        if (!Array.isArray(data.eventGeneration.focuses)) return { ok: false, error: 'eventGeneration.focuses must be an array' };
        for (const f of data.eventGeneration.focuses) {
            if (typeof f?.focus !== 'string' || typeof f?.min !== 'number' || typeof f?.max !== 'number') {
                return { ok: false, error: 'Each focus needs numeric min, max, and string focus' };
            }
            if (f.action) {
                try { parseExpr(f.action); } catch (e) { return { ok: false, error: `Invalid focus action "${f.action}": ${e.message}` }; }
            }
        }
    }
    const resolved = resolvePresetData(data);
    return {
        ok: true,
        preset: {
            name,
            description: String(raw.description || '').trim().slice(0, 240),
            data: resolved,
        },
    };
}

/**
 * Check if a d100 roll is a Mythic GME 2e Chaos double (11, 22, ..., 99 where digit <= chaos).
 */
export function isChaosDouble(roll, chaos) {
    if (roll < 11 || roll > 99) return false;
    if (roll % 11 !== 0) return false;
    return Math.floor(roll / 11) <= clampChaos(chaos);
}

/**
 * Roll a single Fate Question on the genuine 1..100 Mythic Fate Chart.
 * @param {{ question: string, odds: string, justification?: string }} q
 * @param {number} chaos 1..9
 * @param {object} [opts]
 * @param {object} [opts.fateChart]
 * @param {'doubles'|'chaos_die'} [opts.eventTrigger='doubles']
 * @param {() => number} [opts.rng]
 */
export function rollFateQuestion(q, chaos, opts = {}) {
    const rng = opts.rng || defaultRng;
    const c = clampChaos(chaos);
    const odds = normalizeOdds(q?.odds);
    const chart = opts.fateChart || DEFAULT_FATE_CHART;
    const row = chart[String(c)] || DEFAULT_FATE_CHART[String(c)];
    const entry = row?.[odds] || DEFAULT_FATE_CHART[String(c)]?.['50/50'] || { chance: 50, exceptional_yes: 10, exceptional_no: 91 };

    const roll = rollD100(rng);
    const chaosDie = rollD10(rng);

    let outcome = 'No';
    let exceptional = false;
    if (roll <= entry.chance) {
        if (entry.exceptional_yes > 0 && roll <= entry.exceptional_yes) {
            outcome = 'Exceptional Yes';
            exceptional = true;
        } else {
            outcome = 'Yes';
        }
    } else if (entry.exceptional_no > 0 && roll >= entry.exceptional_no) {
        outcome = 'Exceptional No';
        exceptional = true;
    }

    const triggerMode = opts.eventTrigger === 'chaos_die' ? 'chaos_die' : 'doubles';
    const randomEventTriggered = triggerMode === 'chaos_die'
        ? chaosDie <= c
        : isChaosDouble(roll, c);

    return {
        question: String(q?.question || q?.extracted_question || '').trim(),
        odds,
        justification: String(q?.justification || '').trim(),
        chaos: c,
        roll,
        chance: entry.chance,
        exceptionalYes: entry.exceptional_yes,
        exceptionalNo: entry.exceptional_no,
        chaosDie,
        outcome,
        exceptional,
        randomEventTriggered,
        triggerMode,
    };
}

/**
 * Generate a full UNE (Universal NPC Emulator) profile.
 */
export function generateUneNpc(uneData = DEFAULT_UNE, opts = {}) {
    const rng = opts.rng || defaultRng;
    const u = resolvePresetData({ une: uneData }).une;
    return {
        modifier: pick(u.modifiers, rng),
        noun: pick(u.nouns, rng),
        power_level: pick(u.power_levels, rng),
        motivation_verb: pick(u.motivation_verbs, rng),
        motivation_noun: pick(u.motivation_nouns, rng),
        mood: pick(u.moods, rng),
        discussion_focus: pick(u.discussion_focuses, rng),
    };
}

/**
 * Roll an Action + Subject (+ optional Descriptor) meaning pair.
 */
export function rollMeaning(eventGen = DEFAULT_EVENT_GENERATION, rng = defaultRng) {
    const eg = resolvePresetData({ eventGeneration: eventGen }).eventGeneration;
    return {
        action: pick(eg.actions, rng),
        subject: pick(eg.subjects, rng),
        descriptor: pick(eg.descriptors, rng),
    };
}

/**
 * Generate a complete Mythic Random Event using Focus table + safe AST action expressions + Meaning pair.
 * @param {{ characters?: Array<object>, threads?: Array<string|object> }} scene
 * @param {object} [presetData]
 * @param {object} [opts]
 */
export function generateRandomEvent(scene = {}, presetData = null, opts = {}) {
    const rng = opts.rng || defaultRng;
    const resolved = resolvePresetData(presetData);
    const eg = resolved.eventGeneration;
    const focusRoll = rollD100(rng);
    const focusEntry = eg.focuses.find(f => focusRoll >= f.min && focusRoll <= f.max) || eg.focuses[0];
    const meaning = rollMeaning(eg, rng);

    const characters = Array.isArray(scene.characters) ? scene.characters : [];
    const threads = Array.isArray(scene.threads)
        ? scene.threads.map(t => (typeof t === 'string' ? t : t?.title)).filter(Boolean)
        : [];

    const result = {
        focusRoll,
        focus: focusEntry.focus,
        action: meaning.action,
        subject: meaning.subject,
        descriptor: meaning.descriptor,
        characters: [],
        threads: [],
        newNpcs: [],
    };

    const addChar = (c) => {
        if (c && !result.characters.some(x => x.name === c.name)) {
            result.characters.push({ name: c.name, type: c.type || 'NPC' });
        }
    };
    const addThread = (t) => {
        if (t && !result.threads.includes(t)) result.threads.push(t);
    };

    if (focusEntry.action) {
        let ast = null;
        try { ast = parseExpr(focusEntry.action); } catch { ast = null; }
        evalExpr(ast, (name) => {
            const lower = name.toLowerCase();
            if (lower === 'random_thread') {
                if (threads.length) addThread(pick(threads, rng));
                return;
            }
            if (lower.startsWith('random_')) {
                const targetType = lower.slice('random_'.length);
                const matching = characters.filter(c => String(c.type || '').toLowerCase() === targetType);
                const pool = matching.length ? matching : (targetType === 'npc' ? characters.filter(c => String(c.type || '').toLowerCase() !== 'pc') : characters);
                if (pool.length) addChar(pick(pool, rng));
                return;
            }
            if (lower.startsWith('new_')) {
                const rawType = lower.slice('new_'.length);
                const type = rawType === 'npc' ? 'NPC' : rawType.charAt(0).toUpperCase() + rawType.slice(1);
                const une = generateUneNpc(resolved.une, { rng });
                const id = `npc_${Math.floor(rng() * 1e9).toString(36)}`;
                result.newNpcs.push({
                    id,
                    name: `New ${une.modifier} ${une.noun}`,
                    type,
                    une,
                    active: true,
                });
            }
        }, rng);
    }

    return result;
}

/**
 * Mythic GME 2e Scene Check: roll 1d10 vs Chaos Factor.
 *   roll > chaos => Expected Scene
 *   roll <= chaos && roll is odd  => Altered Scene
 *   roll <= chaos && roll is even => Interrupted Scene (with Random Event!)
 */
export function rollSceneCheck(chaos, scene = {}, presetData = null, opts = {}) {
    const rng = opts.rng || defaultRng;
    const c = clampChaos(chaos);
    const roll = rollD10(rng);
    let kind = 'expected';
    let event = null;
    let meaning = null;
    if (roll <= c) {
        if (roll % 2 === 1) {
            kind = 'altered';
            meaning = rollMeaning(resolvePresetData(presetData).eventGeneration, rng);
        } else {
            kind = 'interrupted';
            event = generateRandomEvent(scene, presetData, { rng });
        }
    }
    return { roll, chaos: c, kind, meaning, event };
}

export function getBuiltinPreset(id) {
    return BUILTIN_PRESETS[id] || BUILTIN_PRESETS.classic;
}
