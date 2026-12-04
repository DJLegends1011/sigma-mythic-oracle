// SPDX-License-Identifier: AGPL-3.0-only
// Anti-softening audit: spots a narrator reply that rescues a locked 'No' / 'Exceptional No'.
// Pure and synchronous, because Sigma's reply.final pipeline is synchronous (server/routes/chats.js runHook).

// Rescue phrasing that turns a hard 'No' into "No, but luckily...". Kept narrow on purpose:
// a plain "but" is how a failure gets described too, so only stock rescue turns are listed.
export const RESCUE_PATTERNS = Object.freeze([
    /\b(?:luckily|fortunately|thankfully|mercifully|miraculously)\b/i,
    /\bas luck would have it\b/i,
    /\bby (?:sheer |pure |some )?(?:luck|chance|a miracle)\b/i,
    /\bjust in (?:the nick of )?time\b/i,
    /\bat the (?:very )?last (?:second|moment|minute|instant)\b/i,
    /\bsomehow,? (?:(?:you|he|she|they|i|we) )?(?:manages?|managed|still)\b/i,
    /\b(?:you|he|she|they|i|we) (?:still )?(?:manages?|managed) to\b/i,
    /\bno harm (?:was |is )?done\b/i,
    /\bit (?:turns|turned) out (?:fine|okay|alright|well)\b/i,
    /\bbut (?:then|still),? (?:you|he|she|they|i|we) (?:manage|succeed|get|got|find|found)\b/i,
]);

const NO_OUTCOMES = new Set(['No', 'Exceptional No']);

/**
 * @param {string} reply the narrator's finished reply text
 * @param {Array<{ question?: string, outcome?: string }>} rolls the locked verdicts for this turn
 * @returns {{ checked: boolean, softened: boolean, hits: string[], noQuestions: string[] }}
 */
export function detectSoftening(reply, rolls) {
    const noQuestions = (Array.isArray(rolls) ? rolls : [])
        .filter(r => NO_OUTCOMES.has(r?.outcome))
        .map(r => String(r.question || '').slice(0, 300));
    const text = String(reply || '');
    if (!noQuestions.length || !text.trim()) return { checked: false, softened: false, hits: [], noQuestions };
    const hits = [];
    for (const re of RESCUE_PATTERNS) {
        const m = text.match(re);
        if (m && !hits.includes(m[0].toLowerCase())) hits.push(m[0].toLowerCase());
        if (hits.length >= 5) break;
    }
    return { checked: true, softened: hits.length > 0, hits, noQuestions };
}
