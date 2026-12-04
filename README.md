# Mythic Oracle (Project Σ Extension)

A native **Solo-TTRPG Game Master Emulator** for Project Σ built on **Mythic GME 2e** (Word Mill Games) and **UNE — The Universal NPC Emulator** (Conjecture Games), inspired by NeoTavern's Mythic Agents.

Instead of trusting an LLM to roll dice or resist sycophancy, Mythic Oracle splits each turn around **real cryptographic JS dice** (`1..100` d100 Fate Chart + Chaos Factor 1–9 + Random Events + UNE NPCs) and injects the locked-in verdict directly into Sigma's prompt.

## Features

- **Real d100 Fate Chart (11 Odds × Chaos 1–9):** Genuine 1–100 rolls with `Exceptional Yes`, `Yes`, `No`, and `Exceptional No` outcomes.
- **Two Random Event Trigger Modes:** Authentic **Mythic GME 2e Doubles** (`11, 22..99` where digit ≤ Chaos) or **Chaos Die** (`1d10 ≤ Chaos`).
- **Before-Send Fate Analyzer (`composer.send`):** Optional fast-model pre-flight pass extracts uncertain Yes/No world/NPC questions (calibrated against odds inflation), rolls real dice, and locks the turn verdict by message digest so regenerate & swipe reuse the same roll.
- **Auto Scene Director (`ctx.events` + `ctx.jobs`):** Background job after assistant replies updates Chaos Factor (`+1`/`-1`), tracks new NPCs (auto-rolling UNE profiles), and updates/resolves plot threads.
- **Known characters vs strangers:** UNE is for when the game is stuck on "who?". The Scene Director and Initialize Scene mark each new name as established (the card, a well-known character, someone the story already characterized) or a stranger. Established characters get a profile written from the story (tagged **From story**); strangers and Random Event NPCs get UNE dice (tagged **Rolled**), and rolled traits reach the prompt and virtual lorebook with UNE's own advice: interpret in context, drop what clashes. Each NPC card can **Describe from story** or **Roll UNE traits** again.
- **Full UNE NPC Generator:** Modifier + Noun, Power Level, Motivation Verb + Noun, Conversation Mood, and Discussion Focus.
- **Mythic 2e Scene Checks:** Roll `1d10` vs Chaos (`Expected`, `Altered` with Meaning twist, or `Interrupted` with Random Event).
- **Tabbed GM Console (`chat.window`):** Oracle dashboard with 1–9 Chaos meter, NPCs, Threads, jump-to-message Log, and Theme Presets.
- **Time-Travel Inspection (`message.action`):** *Oracle at This Message* shows the exact Chaos Factor, NPCs, Threads, and Fate Rolls as of any message (synced via SQLite FK cascade).
- **OOC Assistant Integration:** Registers an Assistant Context Source (`Mythic Oracle`) and an interactive ` ```mythic-oracle-roll ` block so Sigma's OOC Assistant can suggest clickable Fate Rolls.
- **3 Built-in Theme Presets + JSON Import/Export:** *Mythic Universal (Classic)*, *Neon & Noir (Cyberpunk)*, and *Eldritch & Dread (Horror)*, plus full JSON import compatible with NeoTavern Mythic Agents presets.
- **Swipes & regenerates follow the campaign (`message.swiped`, `generation.ended`):** every reply text keeps its own snapshot. A new alternate starts from the campaign as it stood before the reply and gets its own Scene Director pass; swiping back to an earlier alternate restores that alternate's Chaos, NPCs and threads. A Director pass that finishes after you swiped away is dropped instead of overwriting the reply you're looking at.
- **Anti-softening audit (`reply.final`):** after a `No` or `Exceptional No`, the finished reply is read for rescue phrasing ("luckily", "just in time", "somehow manages"). The roll badge turns red and offers **Regenerate strictly**, which adds a strict-retry rule to the verdict block. The reply text itself is never changed. Switch it off in settings.
- **Live reroll / flip on the roll badge (`message.enhance`):** reroll or flip any verdict and rewrite the reply. Rerolling an older turn only rewrites that turn's record; the live campaign stays as it is.
- **Virtual lorebook (`lore.candidates`):** active UNE NPCs and threads reach Sigma's lore engine as `ext:mythic-oracle:cast`, injected only when mentioned.
- **Branch-aware timelines (`chat.created` + `branchOf`):** a branch at message #N starts from the campaign as of #N, with only the rolls of messages it keeps.
- **Library integration (`ctx.query`, `character.card.badge`, `character.details.tab`):** a `Chaos X/9` badge on character cards, filter and sort by Chaos, campaign count or cast size, and a **Mythic** tab in Character Details.
- **Mythic Atlas (`shell.view`):** every campaign, a global UNE codex, and the **Preset Editor**: the Fate Chart (each Chaos row, all 11 odds), Event Focus rows with live 1–100 coverage and overlap checks, every Meaning and UNE list. Built-ins open as a copy; your presets save in place. The server rejects a bad cell or focus expression by name.
- **Lore actions (`lore.entry.action`, `ctx.stores.worlds`):** **Promote UNE NPC → Lorebook Entry** from the NPCs tab, and **Roll Lore Twist** on any lorebook entry: a Random Event aimed at that entry, optionally queued into the open chat's next reply with the entry's text.
- **Chat export (`chat.export`):** the campaign state and roll log ride along in exported chats.

## Macros

Use in any preset or prompt (or set placement to *Macro only*):
- `{{mythic_chaos}}` — Current Chaos Factor (`1`–`9`)
- `{{mythic_scene}}` — Current Scene number & summary
- `{{mythic_characters}}` — Active characters & UNE profiles
- `{{mythic_threads}}` — Active plot threads
- `{{mythic_verdict}}` — Locked Fate Roll & Random Event directive for the current turn
- `{{mythic_state}}` — Full GM state block

## Keyboard Shortcuts (in Conversation)

- `Alt+Shift+F` — Ask Mythic Fate Chart
- `Alt+Shift+S` — New Scene Check
- `Alt+Shift+E` — Roll Random Event

## Credits

- **Mythic Game Master Emulator** by Tana Pigeon / [Word Mill Games](https://www.wordmillgames.com/mythic-gme.html)
- **UNE (The Universal NPC Emulator)** by Zach Best / [Conjecture Games](https://www.drivethrucards.com/en/product/134163/une-the-universal-npc-emulator-rev)
- Inspired by **Mythic Agents** in NeoTavern by `bmen25124`
