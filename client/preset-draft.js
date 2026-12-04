// SPDX-License-Identifier: AGPL-3.0-only
// DOM-free helpers behind the Atlas Preset Editor (unit-tested in test/v030.test.mjs).
import { ODDS_LIST } from './constants.js';

export const LIST_FIELDS = Object.freeze([
    { group: 'eventGeneration', key: 'actions', label: 'Meaning: Actions', hint: 'First word of a Meaning pair' },
    { group: 'eventGeneration', key: 'subjects', label: 'Meaning: Subjects', hint: 'Second word of a Meaning pair' },
    { group: 'eventGeneration', key: 'descriptors', label: 'Meaning: Descriptors', hint: 'Adds a flavour word to events' },
    { group: 'une', key: 'modifiers', label: 'UNE Modifiers', hint: 'e.g. grizzled, superstitious' },
    { group: 'une', key: 'nouns', label: 'UNE Nouns / Roles', hint: 'e.g. quartermaster, smuggler' },
    { group: 'une', key: 'power_levels', label: 'UNE Power Levels', hint: 'Relative to the player character' },
    { group: 'une', key: 'motivation_verbs', label: 'UNE Motivation Verbs', hint: 'e.g. claim, avenge, conceal' },
    { group: 'une', key: 'motivation_nouns', label: 'UNE Motivation Nouns', hint: 'e.g. a pardon, the fleet' },
    { group: 'une', key: 'moods', label: 'UNE Conversation Moods', hint: 'Demeanor when met' },
    { group: 'une', key: 'discussion_focuses', label: 'UNE Discussion Focuses', hint: 'What they steer talk toward' },
]);

/** One item per line (commas also split, for pasted lists). */
export function parseList(text) {
    return [...new Set(String(text || '').split(/[\n,]+/).map(s => s.trim()).filter(Boolean))];
}

export function formatList(list) {
    return (Array.isArray(list) ? list : []).join('\n');
}

/** d100 values no focus row covers, as "8-12" style ranges. */
export function focusGaps(focuses) {
    const covered = new Array(101).fill(false);
    for (const f of Array.isArray(focuses) ? focuses : []) {
        const lo = Math.max(1, Number(f.min) || 0);
        const hi = Math.min(100, Number(f.max) || 0);
        for (let n = lo; n <= hi; n++) covered[n] = true;
    }
    const gaps = [];
    for (let n = 1; n <= 100; n++) {
        if (covered[n]) continue;
        let end = n;
        while (end < 100 && !covered[end + 1]) end++;
        gaps.push(n === end ? String(n) : `${n}-${end}`);
        n = end;
    }
    return gaps;
}

/** d100 values claimed by more than one row (the first row in the list wins). */
export function focusOverlaps(focuses) {
    const owner = new Array(101).fill(-1);
    const hits = new Set();
    (Array.isArray(focuses) ? focuses : []).forEach((f, i) => {
        const lo = Math.max(1, Number(f.min) || 0);
        const hi = Math.min(100, Number(f.max) || 0);
        for (let n = lo; n <= hi; n++) {
            if (owner[n] !== -1) hits.add(n); else owner[n] = i;
        }
    });
    return [...hits].sort((a, b) => a - b);
}

/** A deep copy the editor can mutate freely. */
export function draftFromPreset(preset, { asCopy = false } = {}) {
    const data = JSON.parse(JSON.stringify(preset?.data || {}));
    return {
        id: asCopy || preset?.builtIn ? null : (preset?.id || null),
        baseName: preset?.name || '',
        name: asCopy || preset?.builtIn ? `${preset?.name || 'Preset'} (copy)`.slice(0, 64) : (preset?.name || ''),
        description: preset?.description || '',
        data,
    };
}

/** The body POST/PUT /presets expects. */
export function payloadFromDraft(draft) {
    const d = draft.data || {};
    const chart = {};
    for (let c = 1; c <= 9; c++) {
        const row = d.fateChart?.[String(c)];
        if (!row) continue;
        chart[String(c)] = {};
        for (const odds of ODDS_LIST) {
            const e = row[odds];
            if (!e) continue;
            chart[String(c)][odds] = {
                chance: Math.round(Number(e.chance) || 0),
                exceptional_yes: Math.round(Number(e.exceptional_yes) || 0),
                exceptional_no: Math.round(Number(e.exceptional_no) || 0),
            };
        }
    }
    return {
        name: String(draft.name || '').trim(),
        description: String(draft.description || '').trim(),
        data: {
            fateChart: chart,
            eventGeneration: {
                focuses: (d.eventGeneration?.focuses || []).map(f => ({
                    min: Math.round(Number(f.min) || 0),
                    max: Math.round(Number(f.max) || 0),
                    focus: String(f.focus || '').trim(),
                    ...(String(f.action || '').trim() ? { action: String(f.action).trim() } : {}),
                })),
                actions: d.eventGeneration?.actions || [],
                subjects: d.eventGeneration?.subjects || [],
                descriptors: d.eventGeneration?.descriptors || [],
            },
            une: { ...(d.une || {}) },
            characterTypes: d.characterTypes || [],
        },
    };
}
