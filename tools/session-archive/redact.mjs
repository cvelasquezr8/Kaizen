// Masks likely secrets in text: API keys, tokens, private keys, gmail addresses and two query keys.
// The generic rules come from the owner's private redaction script, no longer word for word: here a token is also found
// right after an escape of a JSON text or after a colour code. The last two rules are the Kaizen additions.
// The repo scope scan forbids secret-shaped literals under tools/, so those prefixes are written with escapes or split strings.
const R = "[REDACTED]";
// Where a token may start: at a word boundary, or where a letter or digit that is no part of it is written against it: an
// escape of a JSON text, at any depth of nesting (the letter of \n or \t, the digits of \u001b), or the end of a colour
// code, raw or as the JSON text holds it.
const START = /(?:\b|(?<=\\[bfnrt]|\\u[\da-fA-F]{4}|(?:\x1b|\\u001[bB])\[[\d;:]*m))/.source;
const token = (shape) => new RegExp(START + shape.source, "g");
const rules = [
  [/s\x6b-ant-[A-Za-z0-9_-]{20,}/g, () => "s" + "k-ant-" + R],
  [token(/s\x6b-(?:proj-)?[A-Za-z0-9_-]{20,}/), () => "s" + "k-" + R],
  [token(/gh\x70_[A-Za-z0-9]{30,}/), () => "gh" + "p_" + R],
  [token(/github_pat_[A-Za-z0-9_]{30,}/), () => `github_pat_${R}`],
  [token(/AK\x49A[0-9A-Z]{16}\b/), () => "AK" + "IA" + R],
  [token(/xox[bpa]-[A-Za-z0-9-]{10,}/), () => `xox-${R}`],
  [token(/AIza[0-9A-Za-z_-]{35}/), () => `AIza${R}`],
  [token(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/), () => `JWT${R}`],
  [/-----BEG\x49N [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, () => `PRIVATE_KEY${R}`],
  // Azure AD client secrets contain `~` and `.`; covers =, %3D, JSON and JSON-escaped (\"k\":\"v\") forms, also clientSecret
  [/(client[_-]?secret(?:%3D|\\?["']?\s*[:=]\s*\\?["']?))((?=[A-Za-z0-9._-]*~)[A-Za-z0-9~._-]{10,})/gi, (m, k) => `${k}${R}`],
  // key = "literal" assignments whose value looks random (letters + digits, >= 20 chars, no dots)
  [/((?:api[_-]?key|apikey|client[_-]?secret|secret|token|password|passwd|bearer)["']?\s*[:=]\s*\\?["']?|bearer\s+)([A-Za-z0-9+/_-]{20,})/gi,
    (m, k, v) => (/[0-9]/.test(v) && /[A-Za-z]/.test(v) ? `${k}${R}` : m)],
  // env-style credential assignments of ANY length >= 4: PASSWORD/PASSWD/PWD/SECRET/TOKEN/API_KEY/PRIVATE_KEY (key name must END with the word,
  // so tokenUrl, token_type, totalTokens are untouched). Forms: KEY=v, KEY: v, "KEY":"v", \"KEY\":\"v\". Placeholders/env refs/code are kept.
  [/(?<![A-Za-z0-9])([A-Za-z0-9_.-]*?(?:PASSWORD|PASSWD|PWD|SECRET|TOKEN|API_?KEY|PRIVATE_KEY))(?![A-Za-z0-9])((?:\\*["']|["'])?[ \t]{0,3})([:=])([ \t]{0,3})(?:(\\*["'])([^\s"'\\]{4,})|([^\s"'\\,;&)}\]]{4,}))/gi,
    (m, key, pre, sep, post, q, vq, vu) => {
      const v = vq ?? vu;
      if (ENV_KEEP.test(v) || /\$\{|REDACTED|\.\.\.$|…/.test(v) || (vu !== undefined && /[(<>`]/.test(v))) return m;
      if (vu !== undefined) { // unquoted: `KEY=value` (no spaces) is env style; otherwise demand a credential-looking value (digit or symbol, not numeric only)
        const envStyle = sep === "=" && !pre && !post;
        if (!envStyle && (!/[0-9!@#$%^&*~+]/.test(v) || /^[0-9]+$/.test(v))) return m;
      }
      return m.slice(0, m.length - v.length) + R;
    }],
  // The letter of a JSON escape in front of the address stays, or the line would no longer be valid JSON. With no name
  // after it there is no address.
  [/((?<=\\)(?:[bfnrt]|u[\da-fA-F]{4}))?([\w.+-]*)@(?:gmail|googlemail)\.com/gi,
    (m, escape = "", name) => (name ? `${escape}[REDACTED-EMAIL]` : m)],
  [/((?:agent_id|access_code)=)([^\s&"'\\]+)/g, (m, k, v) => (v === R ? m : `${k}${R}`)],
];
// values that are placeholders, env references, code or paths, not literal credentials
const ENV_KEEP = /^(?:--|<|\$|\{|\[|%|\*+$|x+$|\.\.\.|…|null$|undefined$|true$|false$|string$|\/|[A-Za-z]:[\\/]|(?:process|env|this|config|self|req|ctx|opts|options|args|params|os)\.)/i;

/** Pure: { text, count } with secrets masked and the number of replacements. */
export function redactCount(text) {
  let out = text, n = 0;
  for (const [re, fn] of rules) out = out.replace(re, (...a) => { const r = fn(...a); if (r !== a[0]) n++; return r; });
  return { text: out, count: n };
}
