# Mythic Oracle (Project Σ Extension)

A native **Solo-TTRPG Game Master Emulator** for Project Σ built on **Mythic GME 2e** (Word Mill Games) and **UNE — The Universal NPC Emulator** (Conjecture Games), inspired by NeoTavern's Mythic Agents.

Instead of trusting an LLM to roll dice or resist sycophancy, Mythic Oracle splits each turn around **real cryptographic JS dice** (`1..100` d100 Fate Chart + Chaos Factor 1–9 + Random Events + UNE NPCs) and injects the locked-in verdict directly into Sigma's prompt.

## Features

- **Real d100 Fate Chart (11 Odds × Chaos 1–9):** Genuine 1–100 rolls with `Exceptional Yes`, `Yes`, `No`, and `Exceptional No` outcomes.
- **Two Random Event Trigger Modes:** Authentic **Mythic GME 2e Doubles** (`11, 22..99` where digit ≤ Chaos) or **Chaos Die** (`1d10 ≤ Chaos`).
- **Before-Send Fate Analyzer (`composer.send`):** Optional fast-model pre-flight pass extracts uncertain Yes/No world/NPC questions (calibrated against odds inflation), rolls real dice, and locks the turn verdict by message digest so regenerate & swipe reuse the same roll.
- **Auto Scene Director (`ctx.events` + `ctx.jobs`):** Background job after assistant replies updates Chaos Factor (`+1`/`-1`), tracks new NPCs (auto-rolling UNE profiles), and updates/resolves plot threads.
- **Full UNE NPC Generator:** Modifier + Noun, Power Level, Motivation Verb + Noun, Conversation Mood, and Discussion Focus.
- **Mythic 2e Scene Checks:** Roll `1d10` vs Chaos (`Expected`, `Altered` with Meaning twist, or `Interrupted` with Random Event).
- **Tabbed GM Console (`chat.window`):** Oracle dashboard with 1–9 Chaos meter, NPCs, Threads, jump-to-message Log, and Theme Presets.
- **Time-Travel Inspection (`message.action`):** *Oracle at This Message* shows the exact Chaos Factor, NPCs, Threads, and Fate Rolls as of any message (synced via SQLite FK cascade).
- **OOC Assistant Integration:** Registers an Assistant Context Source (`Mythic Oracle`) and an interactive ` ```mythic-oracle-roll ` block so Sigma's OOC Assistant can suggest clickable Fate Rolls.
- **3 Built-in Theme Presets + JSON Import/Export:** *Mythic Universal (Classic)*, *Neon & Noir (Cyberpunk)*, and *Eldritch & Dread (Horror)*, plus full JSON import compatible with NeoTavern Mythic Agents presets.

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
