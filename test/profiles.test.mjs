// SPDX-License-Identifier: AGPL-3.0-only
// Known vs stranger profiles: established characters keep a profile the model writes from the story,
// strangers get UNE dice tagged 'rolled', and rolled traits reach prompts with UNE's interpret-or-drop hint.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeHarness } from './harness.mjs';
import { parseDirectorOutput, formatStateBlock, ROLLED_HINT } from '../shared/prompts.js';
import { generateRandomEvent, getBuiltinPreset } from '../shared/engine.js';

const LADY = { modifier: 'aristocratic', noun: 'matriarch', power_level: 'Much Stronger', motivation_verb: 'dominate', motivation_noun: 'her suitors', mood: 'Haughty / Amused', discussion_focus: 'her own grandeur' };

function seedChat(h) {
    h.db.prepare('INSERT INTO characters (id, name) VALUES (?, ?)').run('char1', 'Monster Mash Room');
    h.db.prepare('INSERT INTO chats (id, char_id, name) VALUES (?, ?, ?)').run('c1', 'char1', 'Room');
    h.db.prepare('INSERT INTO chat_messages (chat_id, seq, is_user, mes) VALUES (?, ?, ?, ?)').run('c1', 0, 0, 'Four monster women greet you.');
    return h.invoke('patch', '/chats/c1', { enabled: true });
}
const addMsg = (h, seq, isUser, mes) => {
    h.db.prepare('INSERT INTO chat_messages (chat_id, seq, is_user, mes) VALUES (?, ?, ?, ?)').run('c1', seq, isUser ? 1 : 0, mes);
    h.eventListeners[0]([{ entity: 'message', op: 'created', chatId: 'c1', ids: [seq] }], { db: h.db });
};
const lastJob = async (h) => { await h.jobs[h.jobs.length - 1].promise; };
const chars = async (h) => (await h.invoke('get', '/chats/c1')).body.state.characters;

test('parseDirectorOutput keeps a written profile only for known characters with the core fields', () => {
    const out = parseDirectorOutput(JSON.stringify({
        scene_outcome: 'steady',
        add_characters: [
            { name: 'Lady Dimitrescu', type: 'NPC', known: true, profile: LADY },
            { name: 'Guard', type: 'NPC', known: false, profile: LADY },
            { name: 'Half', known: true, profile: { modifier: 'tall' } },
        ],
    }));
    assert.deepEqual(out.addCharacters.map(c => [c.name, c.known, !!c.profile]), [['Lady Dimitrescu', true, true], ['Guard', false, false], ['Half', true, false]]);
    assert.equal(out.addCharacters[0].profile.noun, 'matriarch');
});

test('Scene Director: established characters get the written profile, strangers get UNE dice', async () => {
    const h = makeHarness();
    await seedChat(h);
    addMsg(h, 1, true, 'I walk to the large vampire.');
    h.setLlmReply((req) => {
        assert.match(req.messages[1].content, /Main Character Card: Lyra \| Player Persona: Hero/);
        return JSON.stringify({
            scene_outcome: 'steady', scene_summary: 's',
            add_characters: [
                { name: 'Lady Dimitrescu', type: 'NPC', known: true, profile: LADY },
                { name: 'Bouncer', type: 'NPC', known: false },
                { name: 'Mavis', type: 'NPC', known: true },
            ],
            add_threads: [], resolve_threads: [],
        });
    });
    addMsg(h, 2, false, 'Lady Dimitrescu laughs; a bouncer watches; Mavis pouts.');
    await lastJob(h);
    const list = await chars(h);
    const by = Object.fromEntries(list.map(c => [c.name, c]));
    assert.equal(by['Lady Dimitrescu'].profileSource, 'written');
    assert.deepEqual(by['Lady Dimitrescu'].une, LADY);
    assert.equal(by.Bouncer.profileSource, 'rolled');
    assert.ok(by.Bouncer.une.modifier);
    assert.equal(by.Mavis.profileSource, 'rolled', 'known but no usable profile falls back to dice');
});

test('Initialize Scene uses the same rule', async () => {
    const h = makeHarness();
    await seedChat(h);
    h.setLlmReply(JSON.stringify({
        chaos_rank: 5, scene_summary: 's', threads: [],
        characters: [{ name: 'Lady Dimitrescu', type: 'NPC', known: true, profile: LADY }, { name: 'Janitor', type: 'NPC', known: false }],
    }));
    const r = await h.invoke('post', '/chats/c1/init-scene', {});
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.state.characters.map(c => [c.name, c.profileSource]), [['Lady Dimitrescu', 'written'], ['Janitor', 'rolled']]);
});

test('prompts and lore: rolled traits carry the interpret-or-drop hint, written ones do not; legacy profiles count as rolled', async () => {
    const h = makeHarness();
    await seedChat(h);
    const rolledUne = { modifier: 'lively', noun: 'serf', motivation_verb: 'defile', motivation_noun: 'the elite' };
    await h.invoke('patch', '/chats/c1', {
        characters: [
            { id: 'a', name: 'Lady Dimitrescu', type: 'NPC', une: LADY, profileSource: 'written', active: true },
            { id: 'b', name: 'Morrigan', type: 'NPC', une: rolledUne, profileSource: 'rolled', active: true },
            { id: 'c', name: 'Mavis', type: 'NPC', une: rolledUne, active: true },
        ],
    });
    const books = h.pipelines.get('lore.candidates')([], { db: h.db, chatId: 'c1' });
    const content = Object.fromEntries(Object.values(books[0].data.entries).map(e => [e.comment, e.content]));
    assert.doesNotMatch(content['Mythic: Lady Dimitrescu'], /interpret in context/i);
    assert.match(content['Mythic: Morrigan'], /interpret in context/i);
    assert.match(content['Mythic: Mavis'], /interpret in context/i);

    const state = (await h.invoke('get', '/chats/c1')).body.state;
    const block = formatStateBlock(state);
    assert.match(block, /Lady Dimitrescu \[NPC\] — aristocratic matriarch/);
    assert.ok(block.includes(`Morrigan [NPC] — ${ROLLED_HINT}: lively serf`));
});

test('NPC tab routes: reroll tags rolled; describe writes a profile from the story; a bad answer changes nothing', async () => {
    const h = makeHarness();
    await seedChat(h);
    await h.invoke('patch', '/chats/c1', { characters: [{ id: 'a', name: 'Lady Dimitrescu', type: 'NPC', une: { modifier: 'lively', noun: 'serf', motivation_verb: 'x', motivation_noun: 'y' }, profileSource: 'rolled', active: true }] });

    h.setLlmReply((req) => {
        assert.match(req.messages[1].content, /Character to describe: Lady Dimitrescu/);
        return JSON.stringify(LADY);
    });
    const d = await h.invoke('post', '/chats/c1/une/a/describe', {});
    assert.equal(d.status, 200);
    assert.equal(d.body.npc.profileSource, 'written');
    assert.equal((await chars(h))[0].une.noun, 'matriarch');

    h.setLlmReply('{"modifier":"only"}');
    const bad = await h.invoke('post', '/chats/c1/une/a/describe', {});
    assert.equal(bad.status, 502);
    assert.equal((await chars(h))[0].une.noun, 'matriarch');

    const r = await h.invoke('post', '/chats/c1/une/a/reroll', {});
    assert.equal(r.body.npc.profileSource, 'rolled');
    assert.equal((await h.invoke('post', '/chats/c1/une/zzz/reroll', {})).status, 404);
    assert.equal((await h.invoke('post', '/chats/c1/une', { name: 'Stranger' })).body.npc.profileSource, 'rolled');
});

test('a custom Director prompt still carries the known/stranger rules; page-sent characters are capped', async () => {
    const { buildDirectorMessages } = await import('../shared/prompts.js');
    const sys = buildDirectorMessages({ state: {}, historyText: '', customPrompt: 'House rules only.' })[0].content;
    assert.match(sys, /^House rules only\.\nFor every character in add_characters also decide/);
    assert.match(sys, /never invent against canon/);

    const h = makeHarness();
    await seedChat(h);
    const r = await h.invoke('patch', '/chats/c1', { characters: [{ id: 'a', name: 'N'.repeat(500), notes: 'x'.repeat(5000), une: { modifier: 'm'.repeat(500) }, profileSource: 'bogus', active: true }] });
    const c = r.body.state.characters[0];
    assert.equal(c.name.length, 80);
    assert.equal(c.notes.length, 200);
    assert.equal(c.une.modifier.length, 80);
    assert.equal(c.profileSource, undefined);
    assert.equal(c.active, true);
});

test('Random Event new NPCs are tagged rolled', () => {
    const preset = getBuiltinPreset('classic').data;
    const focuses = [{ min: 1, max: 100, focus: 'Introduce a new NPC', action: 'new_npc' }];
    const ev = generateRandomEvent({}, { ...preset, eventGeneration: { ...preset.eventGeneration, focuses } });
    assert.equal(ev.newNpcs[0].profileSource, 'rolled');
});
