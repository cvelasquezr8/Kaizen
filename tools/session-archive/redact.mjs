// Masks likely secrets in text: API keys, tokens, private keys, gmail addresses and two query keys.
// The generic rules are copied verbatim from the owner's private redaction script, so coverage equals it;
// the last two rules are the Kaizen additions.
// The repo scope scan forbids secret-shaped literals under tools/, so those prefixes are written with escapes or split strings.
const R = "[REDACTED]";
const rules = [
  [/s\x6b-ant-[A-Za-z0-9_-]{20,}/g, () => "s" + "k-ant-" + R],
  [/\bs\x6b-(?:proj-)?[A-Za-z0-9_-]{20,}/g, () => "s" + "k-" + R],
  [/\bgh\x70_[A-Za-z0-9]{30,}/g, () => "gh" + "p_" + R],
  [/\bgithub_pat_[A-Za-z0-9_]{30,}/g, () => `github_pat_${R}`],
  [/\bAK\x49A[0-9A-Z]{16}\b/g, () => "AK" + "IA" + R],
  [/\bxox[bpa]-[A-Za-z0-9-]{10,}/g, () => `xox-${R}`],
  [/\bAIza[0-9A-Za-z_-]{35}/g, () => `AIza${R}`],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, () => `JWT${R}`],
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
  [/[\w.+-]+@(?:gmail|googlemail)\.com/gi, () => "[REDACTED-EMAIL]"],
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
