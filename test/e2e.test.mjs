import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const EXT_DIR = path.resolve(here, '..');
const kitPath = [
    process.env.SIGMA_DIR && path.resolve(process.env.SIGMA_DIR, 'tools/extension-kit/index.mjs'),
    path.resolve(here, '../../../../ProjectSigma-main/tools/extension-kit/index.mjs'),
    path.resolve(here, '../../../../../ProjectSigma-main/tools/extension-kit/index.mjs'),
    'D:/ProjectSigma-main/tools/extension-kit/index.mjs',
].filter(Boolean).find((p) => fs.existsSync(p));

assert.ok(kitPath, 'ProjectSigma tools/extension-kit/index.mjs not found (set SIGMA_DIR)');
const { startSigma, lintExtension } = await import(pathToFileURL(kitPath).href);

test('mythic-oracle: real headless Sigma server + client host e2e', async () => {
    assert.deepEqual(lintExtension(EXT_DIR), [], 'lintExtension should report 0 issues');

    const sigma = await startSigma({ extensions: [EXT_DIR], prefix: 'mythic-oracle-e2e' });
    let page = null;
    try {
        // 1. Verify manifest & server load with no broken/error state
        const inv0 = await sigma.session.api('/extensions');
        assert.equal(inv0.status, 200);
        const row0 = (inv0.body.extensions || []).find((e) => e.id === 'mythic-oracle');
        assert.ok(row0, 'mythic-oracle must appear in /api/extensions');
        assert.equal(row0.error || null, null, `extension must not be broken: ${row0.error}`);

        // 2. Enable extension on the real server
        const en = await sigma.session.enable('mythic-oracle', true);
        assert.equal(en.status, 200, `enable failed: ${JSON.stringify(en.body)}`);

        const ext = sigma.session.ext('mythic-oracle');
        const presets = await ext('/presets');
        assert.equal(presets.status, 200, `presets failed: ${JSON.stringify(presets.body)}`);
        assert.ok(Array.isArray(presets.body.presets) && presets.body.presets.length >= 3);

        // 3. Import a real character card and create a real chat
        const char = await sigma.session.importCard({
            name: 'Aurelia',
            description: 'A clockwork archivist in the sunken spire.',
            first_mes: 'The brass gears stop turning as you enter.',
        });
        const chatRes = await sigma.session.api(`/characters/${char.id}/chats`, 'POST', { name: 'Spire Run' });
        assert.ok(chatRes.status === 200 || chatRes.status === 201, `create chat failed: ${JSON.stringify(chatRes.body)}`);
        const chatId = chatRes.body.id || chatRes.body.chat?.id;
        assert.ok(chatId, `chatId missing: ${JSON.stringify(chatRes.body)}`);

        // 4. Enable Mythic on the chat, set chaos, add a thread & NPC, roll fate + UNE
        const patched = await ext(`/chats/${chatId}`, 'PATCH', { enabled: true, chaos: 7, activePresetId: 'classic' });
        assert.equal(patched.status, 200, `patch chat failed: ${JSON.stringify(patched.body)}`);
        assert.equal(patched.body.state.chaos, 7);

        const fate = await ext(`/chats/${chatId}/fate`, 'POST', {
            question: 'Is the vault door unlocked?',
            odds: '50/50',
        });
        assert.equal(fate.status, 200, `fate roll failed: ${JSON.stringify(fate.body)}`);
        assert.ok(fate.body.roll.roll >= 1 && fate.body.roll.roll <= 100);

        const une = await ext(`/chats/${chatId}/une`, 'POST', {
            name: 'Vex',
            relationship: 'wary',
        });
        assert.equal(une.status, 200, `une roll failed: ${JSON.stringify(une.body)}`);
        const npcId = une.body.npc.id;
        assert.ok(npcId);

        // 5. Promote UNE NPC to a real Sigma lorebook entry
        const promoted = await ext(`/chats/${chatId}/une/${npcId}/promote`, 'POST', {});
        assert.equal(promoted.status, 200, `promote failed: ${JSON.stringify(promoted.body)}`);
        assert.ok(promoted.body.worldName && promoted.body.entry !== undefined, `promote missing world/entry: ${JSON.stringify(promoted.body)}`);

        // 6. Check Sigma's real prompt builder includes the Mythic Oracle block
        const promptRes = await sigma.session.api(`/chats/${chatId}/prompt`);
        assert.equal(promptRes.status, 200, `prompt failed: ${JSON.stringify(promptRes.body)}`);
        const promptText = JSON.stringify(promptRes.body);
        assert.match(promptText, /MYTHIC|Chaos Factor/i, 'real Sigma prompt should include Mythic Oracle block');

        // 6b. Append a real assistant reply via Sigma's chats-store while pending fate roll is set (exercises real Sigma events.on listener + db.transaction)
        const sigmaRoot = path.resolve(path.dirname(kitPath), '..', '..');
        const { appendChatMessage } = await import(pathToFileURL(path.join(sigmaRoot, 'server/db/chats-store.js')).href);
        appendChatMessage(sigma.db(), chatId, {
            is_user: false,
            name: 'Aurelia',
            mes: 'The brass lock clicks open with a hiss of steam.',
        });
        await new Promise((r) => setTimeout(r, 100));
        const afterReply = await ext(`/chats/${chatId}`);
        assert.equal(afterReply.status, 200);
        assert.equal(afterReply.body.state.pending, null, 'pending rolls should clear after assistant reply via real events.on listener');

        // 7. Check Library query projection & Atlas & character campaigns
        const charsRes = await sigma.session.api('/characters');
        assert.equal(charsRes.status, 200, `GET /characters failed: ${JSON.stringify(charsRes.body)}`);
        const listed = (charsRes.body.items || charsRes.body.characters || []).find((c) => c.id === char.id);
        assert.ok(listed, 'imported character should appear in /characters');
        assert.equal(listed.ext?.['mythic-oracle']?.chaos, 7, `expected projected ext.mythic-oracle.chaos=7, got ${JSON.stringify(listed.ext)}`);

        const atlas = await ext('/atlas');
        assert.equal(atlas.status, 200, `atlas failed: ${JSON.stringify(atlas.body)}`);
        assert.ok(atlas.body.campaigns.length >= 1);

        const charCamp = await ext(`/characters/${char.id}/campaigns`);
        assert.equal(charCamp.status, 200, `char campaigns failed: ${JSON.stringify(charCamp.body)}`);
        assert.equal(charCamp.body.campaigns.length, 1);

        // 8. Standalone UNE roller + Lore Twist
        const soloUne = await ext('/une/roll', 'POST', { presetId: 'classic' });
        assert.equal(soloUne.status, 200);
        assert.ok(soloUne.body.une?.modifier && soloUne.body.une?.noun);

        const twist = await ext('/lore/twist', 'POST', { presetId: 'classic' });
        assert.equal(twist.status, 200);
        assert.ok(twist.body.meaning?.action && twist.body.meaning?.subject && twist.body.event?.focus);

        // 8a. v0.3.0 on real Sigma: swipe sync over a real appendSwipe, preset editor PUT, lore twist queued, npcs sort key
        const { appendSwipe } = await import(pathToFileURL(path.join(sigmaRoot, 'server/db/chats-store.js')).href);
        const msgs = (await sigma.session.api(`/chats/${chatId}`)).body.messages || [];
        const lastSeq = msgs.length ? (msgs[msgs.length - 1].seq ?? msgs.length - 1) : null;
        assert.ok(Number.isInteger(lastSeq), `could not find last message seq: ${JSON.stringify(msgs.slice(-1))}`);
        appendSwipe(sigma.db(), chatId, lastSeq, 'Alternate: the lock stays shut and an alarm wails.');
        await new Promise((r) => setTimeout(r, 50));
        const synced = await ext(`/chats/${chatId}/swipe-sync`, 'POST', { seq: lastSeq });
        assert.equal(synced.status, 200, `swipe-sync failed: ${JSON.stringify(synced.body)}`);
        assert.equal(synced.body.synced, true, `swipe-sync did not sync: ${JSON.stringify(synced.body)}`);

        const classicFull = await ext('/presets/classic');
        assert.equal(Object.keys(classicFull.body.preset.data.fateChart).length, 9);
        const made = await ext('/presets', 'POST', { name: 'E2E Pirates', data: { une: { moods: ['salty'] } } });
        assert.equal(made.status, 201, `preset create failed: ${JSON.stringify(made.body)}`);
        const edited = await ext(`/presets/${made.body.id}`, 'PUT', { name: 'E2E Pirates 2', data: { une: { moods: ['briny'] } } });
        assert.equal(edited.status, 200, `preset PUT failed: ${JSON.stringify(edited.body)}`);

        const loreTwist = await ext('/lore/twist', 'POST', { entry: { comment: 'Sunken Spire', key: ['spire'], content: 'A tower under the sea.' }, chatId, attach: true });
        assert.equal(loreTwist.status, 200);
        assert.equal(loreTwist.body.queued, true);
        const promptAfterTwist = JSON.stringify((await sigma.session.api(`/chats/${chatId}/prompt`)).body);
        assert.match(promptAfterTwist, /Twist on this lore: Sunken Spire/, 'queued lore twist should reach the real prompt');

        // 8b. Verify every client ES module and stylesheet is actually served over HTTP /ext/mythic-oracle/*
        // (page.boot() uses Node file:// imports, which would miss sibling-folder 404s like ../shared/*)
        const visited = new Set();
        const checkServedModule = async (relPosix) => {
            const norm = path.posix.normalize(relPosix);
            if (visited.has(norm)) return;
            visited.add(norm);
            const res = await fetch(`${sigma.base}/ext/mythic-oracle/${norm}`, {
                headers: { cookie: sigma.session.cookie || '' },
            });
            assert.equal(res.status, 200, `GET /ext/mythic-oracle/${norm} returned ${res.status} (client import not served by Sigma)`);
            const src = await res.text();
            const re = /(?:^|\n)\s*import\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g;
            for (const m of src.matchAll(re)) {
                const spec = m[1];
                if (!spec.startsWith('.')) continue;
                const target = path.posix.join(path.posix.dirname(norm), spec);
                await checkServedModule(target);
            }
        };
        await checkServedModule('client/index.js');
        await checkServedModule('client/style.css');
        assert.ok(visited.size >= 5, `expected >=5 client assets checked over HTTP, got ${visited.size}`);

        // Verify client/constants.js ODDS_LIST stays in lockstep with shared/tables.js
        const [{ ODDS_LIST: clientOdds }, { ODDS_LIST: sharedOdds }] = await Promise.all([
            import(pathToFileURL(path.join(EXT_DIR, 'client/constants.js')).href),
            import(pathToFileURL(path.join(EXT_DIR, 'shared/tables.js')).href),
        ]);
        assert.deepEqual(clientOdds, sharedOdds, 'client/constants.js ODDS_LIST drifted from shared/tables.js');

        // 9. Boot the real client extension host (page.mjs) and verify client/index.js loads cleanly
        page = await sigma.session.page();
        await page.boot();

        const windows = page.host.getChatWindows ? page.host.getChatWindows() : [];
        assert.ok(
            windows.some((w) => w.extId === 'mythic-oracle' || w.id === 'mythic-oracle-panel' || String(w.id).includes('mythic')),
            `expected mythic-oracle chat window registered, got: ${JSON.stringify(windows.map((w) => w.id))}`
        );

        // Disable and re-enable on the live client host to verify clean teardown + reload
        await page.enable('mythic-oracle', false);
        const windowsOff = page.host.getChatWindows ? page.host.getChatWindows() : [];
        assert.ok(!windowsOff.some((w) => w.extId === 'mythic-oracle'), 'chat window should unregister on disable');

        await page.enable('mythic-oracle', true);
        const windowsOn = page.host.getChatWindows ? page.host.getChatWindows() : [];
        assert.ok(windowsOn.some((w) => w.extId === 'mythic-oracle'), 'chat window should re-register on re-enable');

        // Lore twist lives on lorebook entries, the oracle toggle on chat cards
        assert.equal(typeof page.host.actionsFor, 'function', 'kit page host must expose actionsFor');
        const loreIds = page.host.actionsFor('lore', { world: 'W', uid: 1, entry: { comment: 'x', key: [], content: '' }, chatId }).map((a) => a.id);
        assert.ok(loreIds.some((id) => String(id).includes('roll-twist')), `lore actions: ${JSON.stringify(loreIds)}`);
        const cardIds = page.host.actionsFor('chatCard', { chatId, charId: char.id }).map((a) => a.id);
        assert.ok(cardIds.some((id) => String(id).includes('toggle-oracle')), `chatCard actions: ${JSON.stringify(cardIds)}`);
        assert.ok(!page.host.actionsFor('chatCard', { chatId: null, charId: char.id }).some((a) => String(a.id).includes('toggle-oracle')), 'toggle needs a chat');
    } finally {
        if (page) page.close();
        sigma.close();
    }
});
