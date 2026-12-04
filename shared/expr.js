// SPDX-License-Identifier: AGPL-3.0-only
// Zero-dependency safe recursive-descent parser & evaluator for Event Focus action expressions.
// Grammar:
//   expr    := orExpr
//   orExpr  := andExpr ( 'or' andExpr )*
//   andExpr := primary ( 'and' primary )*
//   primary := '(' expr ')' | IDENT
// Supports both lowercase keywords ('and', 'or') and symbols ('&&', '||').

const IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_-]*$/;
const MAX_TOKENS = 64;

/**
 * Tokenize an event focus action expression.
 * @param {string} input
 * @returns {Array<{ type: 'IDENT'|'AND'|'OR'|'LPAREN'|'RPAREN', value: string }>}
 */
export function tokenizeExpr(input) {
    if (typeof input !== 'string') return [];
    const s = input.trim();
    if (!s) return [];
    const tokens = [];
    let i = 0;
    while (i < s.length) {
        const ch = s[i];
        if (/\s/.test(ch)) { i++; continue; }
        if (tokens.length >= MAX_TOKENS) throw new Error('Event action expression is too long');
        if (ch === '(') { tokens.push({ type: 'LPAREN', value: '(' }); i++; continue; }
        if (ch === ')') { tokens.push({ type: 'RPAREN', value: ')' }); i++; continue; }
        if (ch === '&' && s[i + 1] === '&') { tokens.push({ type: 'AND', value: 'and' }); i += 2; continue; }
        if (ch === '|' && s[i + 1] === '|') { tokens.push({ type: 'OR', value: 'or' }); i += 2; continue; }
        if (/[a-zA-Z_]/.test(ch)) {
            let j = i + 1;
            while (j < s.length && /[a-zA-Z0-9_-]/.test(s[j])) j++;
            const word = s.slice(i, j);
            const lower = word.toLowerCase();
            if (lower === 'and') tokens.push({ type: 'AND', value: 'and' });
            else if (lower === 'or') tokens.push({ type: 'OR', value: 'or' });
            else tokens.push({ type: 'IDENT', value: word });
            i = j;
            continue;
        }
        throw new Error(`Unexpected character '${ch}' in event action expression`);
    }
    return tokens;
}

/**
 * Parse an event focus action expression into an AST.
 * @param {string} input
 * @returns {object | null}
 */
export function parseExpr(input) {
    const tokens = tokenizeExpr(input);
    if (!tokens.length) return null;
    let pos = 0;
    const peek = () => tokens[pos] || null;
    const take = () => tokens[pos++] || null;

    function parseOr() {
        let left = parseAnd();
        while (peek()?.type === 'OR') {
            take();
            const right = parseAnd();
            left = { type: 'OR', left, right };
        }
        return left;
    }

    function parseAnd() {
        let left = parsePrimary();
        while (peek()?.type === 'AND') {
            take();
            const right = parsePrimary();
            left = { type: 'AND', left, right };
        }
        return left;
    }

    function parsePrimary() {
        const tok = peek();
        if (!tok) throw new Error('Unexpected end of event action expression');
        if (tok.type === 'LPAREN') {
            take();
            const inner = parseOr();
            if (peek()?.type !== 'RPAREN') throw new Error('Missing closing parenthesis in event action expression');
            take();
            return inner;
        }
        if (tok.type === 'IDENT' && IDENT_RE.test(tok.value)) {
            take();
            return { type: 'IDENT', name: tok.value };
        }
        throw new Error(`Unexpected token '${tok.value}' in event action expression`);
    }

    const ast = parseOr();
    if (pos < tokens.length) throw new Error(`Unexpected trailing token '${tokens[pos].value}'`);
    return ast;
}

/**
 * Evaluate a parsed AST: 'AND' executes both sides, 'OR' randomly picks one branch,
 * and 'IDENT' invokes onAction(name).
 * @param {object | null} ast
 * @param {(name: string) => void} onAction
 * @param {() => number} [rng] Returns float in [0, 1)
 */
export function evalExpr(ast, onAction, rng = Math.random) {
    if (!ast) return;
    if (ast.type === 'IDENT') {
        onAction(ast.name);
        return;
    }
    if (ast.type === 'AND') {
        evalExpr(ast.left, onAction, rng);
        evalExpr(ast.right, onAction, rng);
        return;
    }
    if (ast.type === 'OR') {
        const branch = rng() < 0.5 ? ast.left : ast.right;
        evalExpr(branch, onAction, rng);
    }
}
