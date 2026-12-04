// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseExpr, evalExpr } from '../shared/expr.js';
import {
    rollFateQuestion, isChaosDouble, generateUneNpc, generateRandomEvent,
    rollSceneCheck, validatePreset, normalizeOdds,
} from '../shared/engine.js';
import { extractJson, parseAnalyzerOutput, parseDirectorOutput, formatStateBlock, formatVerdictBlock } from '../shared/prompts.js';

// Deterministic sequence RNG helper (values in [0, 1))
function seqRng(vals) {
    let i = 0;
    return () => vals[i++ % vals.length];
}

test('Fate Chart uses genuine 1..100 d100 distribution (hits all 4 outcomes including Exceptional No)', () => {
    // At Chaos 5, 50/50: chance=50, exc_yes=10, exc_no=91
    const rExcYes = rollFateQuestion({ question: 'Door unlocked?', odds: '50/50' }, 5, { rng: seqRng([0.05, 0.5]) }); // roll=6
    assert.equal(rExcYes.roll, 6);
    assert.equal(rExcYes.outcome, 'Exceptional Yes');
    assert.equal(rExcYes.exceptional, true);

    const rYes = rollFateQuestion({ question: 'Door unlocked?', odds: '50/50' }, 5, { rng: seqRng([0.30, 0.5]) }); // roll=31
    assert.equal(rYes.roll, 31);
    assert.equal(rYes.outcome, 'Yes');

    const rNo = rollFateQuestion({ question: 'Door unlocked?', odds: '50/50' }, 5, { rng: seqRng([0.70, 0.5]) }); // roll=71
    assert.equal(rNo.roll, 71);
    assert.equal(rNo.outcome, 'No');

    const rExcNo = rollFateQuestion({ question: 'Door unlocked?', odds: '50/50' }, 5, { rng: seqRng([0.95, 0.5]) }); // roll=96
    assert.equal(rExcNo.roll, 96);
    assert.equal(rExcNo.outcome, 'Exceptional No');
    assert.equal(rExcNo.exceptional, true);

    // Statistical sanity over 5000 real rolls at Chaos 5, 50/50
    const counts = { 'Exceptional Yes': 0, Yes: 0, No: 0, 'Exceptional No': 0 };
    for (let i = 0; i < 5000; i++) {
        const r = rollFateQuestion({ question: 'Test', odds: '50/50' }, 5);
        counts[r.outcome]++;
    }
    assert.ok(counts['Exceptional Yes'] > 250, `Expected Exc Yes > 250, got ${counts['Exceptional Yes']}`);
    assert.ok(counts['Exceptional No'] > 250, `Expected Exc No > 250, got ${counts['Exceptional No']}`);
    assert.ok(counts.No > 1500, `Expected No > 1500, got ${counts.No}`);
});

test('Mythic 2e Doubles trigger and Chaos Die trigger both work accurately', () => {
    assert.equal(isChaosDouble(11, 5), true);
    assert.equal(isChaosDouble(55, 5), true);
    assert.equal(isChaosDouble(66, 5), false);
    assert.equal(isChaosDouble(66, 6), true);
    assert.equal(isChaosDouble(42, 9), false);

    // roll=33 (0.32 -> 33) at Chaos 5 triggers doubles
    const rDouble = rollFateQuestion({ question: 'Q', odds: '50/50' }, 5, { eventTrigger: 'doubles', rng: seqRng([0.32, 0.9]) });
    assert.equal(rDouble.roll, 33);
    assert.equal(rDouble.randomEventTriggered, true);

    // roll=34 does not trigger doubles, but chaosDie=3 (0.2 -> 3) triggers chaos_die at Chaos 5
    const rNoDouble = rollFateQuestion({ question: 'Q', odds: '50/50' }, 5, { eventTrigger: 'doubles', rng: seqRng([0.33, 0.2]) });
    assert.equal(rNoDouble.randomEventTriggered, false);
    const rChaosDie = rollFateQuestion({ question: 'Q', odds: '50/50' }, 5, { eventTrigger: 'chaos_die', rng: seqRng([0.33, 0.2]) });
    assert.equal(rChaosDie.chaosDie, 3);
    assert.equal(rChaosDie.randomEventTriggered, true);
});

test('Event action AST parser handles AND/OR/parens and rejects invalid syntax', () => {
    const ast = parseExpr('new_npc and (random_thread or random_pc)');
    const ranLeft = [];
    evalExpr(ast, (n) => ranLeft.push(n), () => 0.1);
    assert.deepEqual(ranLeft, ['new_npc', 'random_thread']);

    const ranRight = [];
    evalExpr(ast, (n) => ranRight.push(n), () => 0.9);
    assert.deepEqual(ranRight, ['new_npc', 'random_pc']);

    assert.throws(() => parseExpr('new_npc and (random_thread'), /parenthesis/i);
    assert.throws(() => parseExpr('bad;injection()'), /Unexpected character/i);
});

test('UNE NPC generator and Random Event generator produce complete structures', () => {
    const une = generateUneNpc();
    for (const k of ['modifier', 'noun', 'power_level', 'motivation_verb', 'motivation_noun', 'mood', 'discussion_focus']) {
        assert.ok(typeof une[k] === 'string' && une[k].length > 0, `Missing UNE field ${k}`);
    }
    // Force focus roll = 30 -> 'Introduce a new NPC' (action: 'new_npc')
    const ev = generateRandomEvent({ characters: [{ name: 'Alice', type: 'NPC' }], threads: ['Find the key'] }, null, { rng: seqRng([0.29, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8]) });
    assert.equal(ev.focus, 'Introduce a new NPC');
    assert.equal(ev.newNpcs.length, 1);
    assert.ok(ev.newNpcs[0].une.modifier);
});

test('Scene Check distinguishes Expected, Altered, and Interrupted scenes', () => {
    const exp = rollSceneCheck(5, {}, null, { rng: seqRng([0.8]) }); // d10=9 > 5
    assert.equal(exp.kind, 'expected');

    const alt = rollSceneCheck(5, {}, null, { rng: seqRng([0.2, 0.1, 0.2, 0.3]) }); // d10=3 <= 5, odd
    assert.equal(alt.kind, 'altered');
    assert.ok(alt.meaning?.action && alt.meaning?.subject);

    const intp = rollSceneCheck(5, {}, null, { rng: seqRng([0.3, 0.05, 0.1, 0.2, 0.3]) }); // d10=4 <= 5, even
    assert.equal(intp.kind, 'interrupted');
    assert.ok(intp.event?.focus);
});

test('Preset validator accepts NeoTavern-style presets and rejects bad focus actions', () => {
    const ok = validatePreset({ name: 'Space Opera', data: { eventGeneration: { focuses: [{ min: 1, max: 100, focus: 'Warp Anomaly', action: 'new_npc and random_thread' }] } } });
    assert.equal(ok.ok, true);
    assert.equal(ok.preset.name, 'Space Opera');
    assert.ok(ok.preset.data.une.modifiers.length > 0);

    const bad = validatePreset({ name: 'Broken', data: { eventGeneration: { focuses: [{ min: 1, max: 100, focus: 'X', action: 'foo((' }] } } });
    assert.equal(bad.ok, false);
});

test('Prompt JSON extraction, normalization, and formatting work cleanly', () => {
    assert.equal(normalizeOdds('very unlikely'), 'Very Unlikely');
    assert.deepEqual(extractJson('Here you go:\n```json\n{"a":1}\n```'), { a: 1 });
    assert.deepEqual(extractJson('Thinking... {"questions":[{"question":"Is it locked?","odds":"unlikely"}]} done'), {
        questions: [{ question: 'Is it locked?', odds: 'unlikely' }],
    });
    const parsed = parseAnalyzerOutput('{"justification":"Uncertain","questions":[{"question":"Guard asleep?","odds":"very unlikely"}]}', 2);
    assert.equal(parsed.questions.length, 1);
    assert.equal(parsed.questions[0].odds, 'Very Unlikely');

    const dir = parseDirectorOutput('{"scene_outcome":"chaotic","scene_summary":"Alarms blare","add_characters":[{"name":"Vex","type":"Rival"}],"add_threads":["Escape the vault"]}');
    assert.equal(dir.sceneOutcome, 'chaotic');
    assert.equal(dir.addCharacters[0].name, 'Vex');

    const stateText = formatStateBlock({ sceneNumber: 2, chaos: 6, sceneSummary: 'Rainy alley', characters: [{ name: 'Vex', type: 'Rival', active: true }], threads: [{ title: 'Escape', status: 'active' }] });
    assert.match(stateText, /Chaos Factor: 6\/9/);
    assert.match(stateText, /Vex/);
    const verdictText = formatVerdictBlock({ rolls: [{ question: 'Locked?', odds: '50/50', outcome: 'No', roll: 72, chance: 50 }], events: [] });
    assert.match(verdictText, /\*\*No\*\*/);
});
