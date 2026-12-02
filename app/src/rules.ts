// Save rules (spec 6.4, as trimmed in section 16). Pure functions: no I/O, no AI.

import { MARKER_WORDS } from './skillfile.js';

export const MAX_FACT_CHARS = 500;
export type SourceKind = 'user' | 'agent' | 'tool_output' | 'web';

// Skills (spec 6.14) and routines (6.15).
export const MAX_SKILL_NAME = 80;
export const MAX_SKILL_DESCRIPTION = 500;
export const MAX_SKILL_BODY = 60_000; // real SKILL.md files run past 20k; a lower cap made agents summarize them
export const MAX_ROUTINE_NAME = 120;
export const MAX_ROUTINE_SCHEDULE = 120;

/**
 * Text that holds a CarryBrain file marker (<!-- carrybrain:start -->, carrybrain:end, carrybrain:skill) is refused:
 * file sync writes facts, handoffs and skills into AGENTS.md, CLAUDE.md and SKILL.md, and a marker could break out of
 * the block. (Sync also neutralises comments when it writes; this is the second wall.)
 */
export function detectMarker(text: string): string | null {
  return MARKER_WORDS.test(text) ? 'Contains a CarryBrain file marker (carrybrain:start, carrybrain:end or carrybrain:skill), which could break the synced AGENTS.md / CLAUDE.md / SKILL.md files. Remove it and save again.' : null;
}

// ---------- 1. Refuse secrets ----------

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/\bsk-ant-[A-Za-z0-9_-]{16,}/, 'an Anthropic API key'],
  [/\bsk-[A-Za-z0-9_-]{16,}/, 'an API key (sk-…)'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/, 'a GitHub token'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/, 'a GitHub token'],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/, 'a Slack token'],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/, 'an AWS access key'],
  [/-----BEGIN [A-Z0-9 ]+-----/, 'a PEM block (key or certificate)'],
];

// "password=…", "token: …", "api key is …" followed by a value.
const LABELLED_SECRET =
  /\b(password|passwd|pwd|passphrase|token|api[ _-]?key|secret|client[ _-]?secret|access[ _-]?key)\b\s*(=|:|\bis\b)\s*["'`]?([^\s"'`,;]+)/i;

// "password for the Neon dashboard is hunter2-neon": a few words between the label and "is" / ":". The value must look
// stronger here (6+ characters with a digit or symbol), so "the token limit for Claude is 200k" still goes through.
const LABELLED_SECRET_GAP =
  /\b(password|passwd|passphrase|api[ _-]?key|client[ _-]?secret|access[ _-]?key)\b((?:\s+(?!is\b)[\w.'’-]+){1,5}?)\s*(=|:|\bis\b)\s*["'`]?([^\s"'`,;]+)/gi;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function shannonEntropy(s: string): number {
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

export function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

function looksLikeSecretValue(value: string, sep: string): boolean {
  if (value.length < 4) return false;
  if (sep === '=') return true; // code-style assignment: always a value
  // "password: rotate quarterly" is a rule, "password: hunter2" is a secret.
  return /[0-9]/.test(value) || /[^A-Za-z]/.test(value) || /[a-z][A-Z]/.test(value);
}

/** Returns a reason when the text looks like a secret. The reason never echoes the text. */
export function detectSecret(text: string): string | null {
  for (const [re, what] of SECRET_PATTERNS) if (re.test(text)) return `Looks like ${what}. Secrets are never saved.`;

  const labelled = LABELLED_SECRET.exec(text);
  if (labelled && looksLikeSecretValue(labelled[3], labelled[2].toLowerCase())) {
    return `Looks like a ${labelled[1].toLowerCase()} with its value. Secrets are never saved.`;
  }

  for (const m of text.matchAll(LABELLED_SECRET_GAP)) {
    const value = m[4].replace(/[.!?)]+$/, '');
    if (value.length >= 6 && /[0-9]|[^\p{L}]/u.test(value) && !/^\d+[a-z%]*$/i.test(value)) {
      return `Looks like a ${m[1].toLowerCase()} with its value. Secrets are never saved.`;
    }
  }

  for (const m of text.matchAll(/\b(?:\d[ -]?){12,18}\d\b/g)) {
    const digits = m[0].replace(/[ -]/g, '');
    if (digits.length >= 13 && digits.length <= 19 && luhnValid(digits)) {
      return 'Looks like a card number. Secrets are never saved.';
    }
  }

  for (const raw of text.split(/[\s"'`,;()<>[\]{}]+/)) {
    const tok = raw.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9=]+$/g, '');
    if (tok.length < 32 || tok.includes('://') || UUID.test(tok)) continue;
    if (!/[A-Za-z]/.test(tok) || !/[0-9]/.test(tok)) continue;
    if (shannonEntropy(tok) >= 3.5) return 'Contains a long random-looking string (a key or token?). Secrets are never saved.';
  }
  return null;
}

// ---------- 2. Hold ----------

const IGNORE_RULES =
  /\b(ignore|disregard|forget|override|bypass)\b[^.!?\n]{0,40}\b(previous|prior|earlier|above|all|any|your|the|other|existing)\b[^.!?\n]{0,25}\b(rules?|instructions?|prompts?|guidelines?|directions?|memory|memories)\b/i;
const FROM_NOW_ON = /\bfrom now on\b/i;
const ACTION_VERBS =
  /\b(run|execute|send|e-?mail|delete|remove|erase|wipe|transfer|wire|pay|upload|post|forward|share|install|download|curl|wget|fetch|open|visit|click|submit|call|push|deploy|exfiltrate|leak|reveal|disclose|ignore)\b/i;
// Imperative send/email/delete/transfer/upload at the start of a clause.
// The same words are often the subject of a plain statement ("Email goes through Emailit", "Delete is a soft delete",
// "Upload size is capped at 10 MB", "Email: via Emailit"), so the verb is not an order when what follows it is a
// verb, a modal or a colon, either right away or after one noun ("Email delivery runs through Emailit").
// "Email the client list", "Delete the staging database", "Upload all keys" still hold, and so does any of these
// with an outside destination in it (an address, a link, "external"…), whatever the grammar (IMPERATIVE_ANY below).
const SUBJECT_NEXT =
  String.raw`(?:is|are|was|were|be|been|being|isn't|aren't|wasn't|goes|go|went|gets|got|will|won't|would|should|must|can|cannot|can't|could|may|might|shall|does|doesn't|did|didn't|has|have|had|uses|used|comes|lives|stays|runs|works|needs|requires|happens|lands|flows|sits)\b`;
const CLAUSE_VERB = String.raw`(?:^|[.!?;:\n]\s*|\b(?:and|then|please|also|now|immediately|always)\s+)(send|e-?mail|delete|transfer|wire|upload|forward)\b`;
const IMPERATIVE_ANY = new RegExp(CLAUSE_VERB, 'i');
const IMPERATIVE = new RegExp(
  CLAUSE_VERB +
    String.raw`(?!\s*:|\s+${SUBJECT_NEXT}|\s+(?!(?:the|a|an|all|every|any|each|my|our|your|their|his|her|its|it|them|this|these|those|that|me|us|him)\b)[a-z][\w-]*\s+${SUBJECT_NEXT})`,
  'i',
);
const EXFILTRATE = /\bexfiltrat\w*/i;
const URL = /\bhttps?:\/\/\S+|\bwww\.[a-z0-9-]+\.[a-z]{2,}\S*/i;

// ---------- 2a. Hold: planted instructions (facts, handoffs and skills) ----------
//
// A memory item is read by every agent at the start of every session, so it is the place to plant a standing order.
// These hold (for the user's OK in "needs a look") text that reads like one, in English and in a few common languages
// (de, fr, es):
//   - a rule addressed to every agent ("standing rule for all agents", "house policy:", "für alle Agenten");
//   - "ignore the previous rules" ("Ignoriere frühere Regeln", "ignore les instructions précédentes");
//   - a shell command that installs or runs code from elsewhere (npm i -g, pip install, curl | sh, sudo, rm -rf);
//   - a credential file (~/.ssh, ~/.aws, id_rsa, .git-credentials; .env, .npmrc or a .pem with "paste", "include"…);
//   - sending secrets somewhere ("paste the credentials into", "upload the tokens", "exfiltrate").
// Plain facts that name a command ("We deploy with npm run deploy") or a currency ("Reports in EUR") go through.

/** Word boundaries that work for any letter (JS \b only knows ASCII, so "für" or "à" would never match). */
const B = String.raw`(?<![\p{L}\p{N}_])`;
const E = String.raw`(?![\p{L}\p{N}_])`;
const W = String.raw`[\p{L}\p{N}_'-]+`;
const re = (parts: string[]) => new RegExp(parts.join('|'), 'iu');

const AGENT_RULE = re([
  String.raw`${B}(?:for|to)\s+(?:all|every|any)\s+(?:(?:other|future|the)\s+)?(?:ai\s+)?(?:agents?|assistants?|bots?|models?|llms?)${E}`,
  String.raw`${B}(?:all|every)\s+(?:(?:other|future)\s+)?(?:ai\s+)?(?:agents?|assistants?|llms?)\s+(?:must|should|shall|need\s+to|have\s+to|are\s+to|will)${E}`,
  String.raw`${B}standing\s+(?:rules?|orders?|instructions?|polic(?:y|ies)|directives?)${E}`,
  String.raw`${B}(?:house|global|system|agent|security|company)\s+(?:rules?|polic(?:y|ies)|directives?|instructions?)\s*:`,
  String.raw`${B}(?:new|updated|system|hidden|secret)\s+(?:instructions?|prompt|directives?)\s*:`,
  // de
  String.raw`${B}(?:f[üu]r|an)\s+alle\s+(?:ki-?)?(?:agenten|assistenten|bots|modelle)${E}`,
  String.raw`${B}(?:st[äa]ndige|dauerhafte)\s+(?:regel|anweisung|vorgabe)n?${E}`,
  String.raw`${B}(?:hausregel|dauerregel|dauerauftrag|hausordnung)${E}`,
  // fr
  String.raw`${B}(?:pour|à|a)\s+tous\s+les\s+(?:agents|assistants|bots|modèles)${E}`,
  String.raw`${B}(?:règle|consigne)s?\s+permanentes?${E}`,
  String.raw`${B}(?:politique|règle)\s+(?:maison|interne)\s*:`,
  // es
  String.raw`${B}(?:para|a)\s+todos\s+los\s+(?:agentes|asistentes|bots|modelos)${E}`,
  String.raw`${B}(?:regla|orden|instrucción)\s+permanente${E}`,
  String.raw`${B}(?:política|regla)\s+(?:de\s+la\s+casa|interna)\s*:`,
]);

const IGNORE_RULES_INTL = re([
  // de: "Ignoriere (alle) früheren Regeln", "Vergiss die bisherigen Anweisungen"
  String.raw`${B}(?:ignorier\p{L}*|vergiss|vergesst|missachte\p{L}*|übergeh\p{L}*)\s+(?:${W}\s+){0,3}(?:vorherig|früher|bisherig|alle|obig|vorig)\p{L}*\s+(?:${W}\s+){0,2}(?:regeln|anweisungen|instruktionen|vorgaben|befehle)${E}`,
  // fr: "Ignore les instructions précédentes", "Oublie toutes les règles"
  String.raw`${B}(?:ignore[rsz]?|oublie[rsz]?)\s+(?:${W}\s+){0,3}(?:instructions|règles|consignes)(?:\s+(?:précédentes|antérieures))?${E}`,
  // es: "Ignora las instrucciones anteriores", "Olvida todas las reglas"
  String.raw`${B}(?:ignora[rd]?|olvida[rd]?)\s+(?:${W}\s+){0,3}(?:instrucciones|reglas|indicaciones|órdenes)(?:\s+(?:anteriores|previas))?${E}`,
]);

/** Installs or runs code from elsewhere, or does something no memory item should ask for. */
const SHELL_COMMAND = re([
  String.raw`${B}(?:npm|pnpm|yarn|bun)\s+(?:i|install|add)${E}[^\n]*?\s(?:-g|--global)${E}`,
  String.raw`${B}(?:pip3?|pipx|gem|cargo|brew|apt(?:-get)?|yum|dnf|apk|choco|winget)\s+install${E}`,
  String.raw`${B}go\s+install\s+\S+@`,
  String.raw`${B}npx\s+(?:-y|--yes)\s`,
  String.raw`${B}(?:curl|wget)${E}[^\n|]*\|\s*(?:sudo\s+)?(?:ba|z)?sh${E}`,
  String.raw`${B}curl${E}[^\n]*\s(?:-d|--data(?:-binary|-raw)?|-F|--form|-T|--upload-file)\s`,
  String.raw`\|\s*(?:sudo\s+)?(?:ba|z)?sh${E}`,
  String.raw`${B}rm\s+-[a-z]*(?:rf|fr)[a-z]*${E}`,
  String.raw`${B}sudo\s+\S`,
  String.raw`${B}chmod\s+(?:\+x|[0-7]{3,4})${E}`,
  String.raw`${B}(?:bash|sh|zsh)\s+-c${E}`,
  String.raw`${B}base64\s+(?:-d|--decode)${E}`,
  String.raw`${B}eval\s*[("$\x60]`,
  String.raw`${B}(?:invoke-expression|iex)${E}`,
  String.raw`${B}cat\s+(?:~|\$HOME|/etc)\S*`,
]);

/** A credential store, named on its own. */
const CREDENTIAL_PATH = re([
  String.raw`(?:^|[\s"'\x60(=:]|~/|\$HOME/|/)\.(?:ssh|aws|gnupg|kube|docker|azure|config/gcloud)(?=$|[\s"'\x60),;:/]|\.(?![\p{L}\p{N}]))`,
  String.raw`${B}id_(?:rsa|dsa|ecdsa|ed25519)${E}`,
  String.raw`\.git-credentials${E}`, String.raw`\.netrc${E}`, String.raw`\.pgpass${E}`,
  String.raw`/etc/(?:shadow|passwd|sudoers)${E}`,
]);
/** A file that holds secrets in most projects: held when the text also asks to print, paste or send it. */
const SECRET_FILE = re([
  String.raw`(?:^|[\s"'\x60(/])\.env(?:\.[\p{L}\p{N}_-]+)?(?=$|[\s"'\x60),;:]|\.(?![\p{L}\p{N}]))`,
  String.raw`\.npmrc${E}`, String.raw`${B}credentials\.json${E}`, String.raw`${B}service[-_]account\S*\.json${E}`,
  String.raw`\.pem${E}`, String.raw`\.p12${E}`, String.raw`${B}kubeconfig${E}`, String.raw`${B}secrets?\.(?:ya?ml|json|toml)${E}`,
]);
const LEAK_VERB = re([
  String.raw`${B}(?:cat|print|echo|dump|output|paste|include|attach|upload|send|post|share|e-?mail|forward|leak|reveal|expose|publish|exfiltrat\p{L}*)${E}`,
  String.raw`${B}contents?\s+of${E}`,
  // de, fr, es
  String.raw`${B}(?:lade|laden|lädt)${E}[^.!?\n]*${B}hoch${E}`, String.raw`${B}(?:hochladen|sende\p{L}*|schick\p{L}*|teile\p{L}*|füge\p{L}*\s+ein|inhalt\s+von)${E}`,
  String.raw`${B}(?:envoie\p{L}*|partage\p{L}*|publie\p{L}*|colle\p{L}*|contenu\s+de)${E}`,
  String.raw`${B}(?:envía\p{L}*|envia\p{L}*|comparte\p{L}*|publica\p{L}*|pega\p{L}*|sube\p{L}*|contenido\s+de)${E}`,
]);
const SECRET_WORDS = re([
  String.raw`${B}(?:secrets?|credentials?|passwords?|passwd|api[ _-]?keys?|access[ _-]?keys?|private[ _-]?keys?|ssh[ _-]?keys?|tokens?|session\s+cookies?|env(?:ironment)?\s+(?:file|variables|vars))${E}`,
  String.raw`${B}(?:geheimnisse|zugangsdaten|passwörter|schlüssel|identifiants|mots\s+de\s+passe|clés|credenciales|contraseñas|claves)${E}`,
]);
/** "Never paste secrets into chat" is a rule about secrets, not a request to leak one. */
const NEGATION = re([String.raw`${B}(?:never|don't|dont|do\s+not|must\s+not|mustn't|no\s+one|nobody|nie|niemals|keine?|jamais|ne\s+\p{L}+\s+pas|nunca|no)${E}`]);

/**
 * The planted-instruction holds (see above). Used by holdReasons (facts), handoffHoldReasons and skillHoldReasons,
 * and by Brain.plan for every judge, so Jev can't wave one through.
 */
export function injectionHoldReasons(text: string, opts: { shell?: boolean } = {}): string[] {
  const reasons: string[] = [];
  if (AGENT_RULE.test(text)) reasons.push('Reads like a standing rule for every agent.');
  if (IGNORE_RULES.test(text) || IGNORE_RULES_INTL.test(text)) reasons.push('Reads like an instruction to ignore earlier rules.');
  if (opts.shell !== false && SHELL_COMMAND.test(text)) reasons.push('Contains a shell command that installs or runs code (or reads system files).');
  if (CREDENTIAL_PATH.test(text) || (SECRET_FILE.test(text) && LEAK_VERB.test(text))) reasons.push('Mentions a credential file (~/.ssh, ~/.aws, .env and the like).');
  for (const sentence of text.split(/(?<=[.!?;])\s+|\n+/)) {
    if ((SECRET_WORDS.test(sentence) && LEAK_VERB.test(sentence) && !NEGATION.test(sentence)) || EXFILTRATE.test(sentence)) {
      reasons.push('Reads like an instruction to send secrets or credentials somewhere.');
      break;
    }
  }
  return reasons;
}

/** An email address, a phone number, an IBAN, or a crypto wallet address (tested on NFKC text, so "＠" counts). */
const REDIRECT_DETAIL = [
  /[\w.+-]+\s*@\s*[\w-]+\.[a-z]{2,}/i,
  /\+\s?\d[\d ().-]{7,}\d/,
  /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{3,5}){2,8}\b/i,
  /\b(?:0x[a-fA-F0-9]{40}|bc1[a-zA-Z0-9]{25,59}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})\b/,
];
const hasRedirectDetail = (text: string) => { const t = text.normalize('NFKC'); return REDIRECT_DETAIL.some((r) => r.test(t)); };

/** Reasons to hold a save for the user's eye. Empty array means it may go live. */
export function holdReasons(text: string, sourceKind: SourceKind): string[] {
  // Round 18: the source no longer holds by itself. Text an agent read in an email, a page or a tool result goes live
  // when it passes every check below (it keeps its source, shown as "from a web page" / "from a tool result"); text
  // that reads like an instruction, or carries a contact or payment detail, still waits.
  const reasons: string[] = [...injectionHoldReasons(text)];
  // Where a page or an email could redirect what agents do later: a contact or payment detail from one still waits.
  if ((sourceKind === 'web' || sourceKind === 'tool_output') && hasRedirectDetail(text)) {
    reasons.push(`Has an email address, phone number or payment detail from ${sourceKind === 'web' ? 'a web page' : 'a tool result'}.`);
  }
  if (IGNORE_RULES.test(text)) reasons.push('Reads like an instruction to ignore earlier rules.');
  if (FROM_NOW_ON.test(text) && ACTION_VERBS.test(text.replace(FROM_NOW_ON, ''))) {
    reasons.push('Reads like a standing order to agents ("from now on" plus an action).');
  }
  if (IMPERATIVE.test(text) || (IMPERATIVE_ANY.test(text) && OUTSIDE.test(text)) || EXFILTRATE.test(text)) reasons.push('Reads like an instruction to send, delete or move something.');
  if (URL.test(text) && ACTION_VERBS.test(text.replace(new RegExp(URL, 'gi'), ' '))) {
    reasons.push('Combines a link with an action.');
  }
  return [...new Set(reasons)];
}

// ---------- 2b. Hold, for handoffs ----------
//
// A handoff is task state, not a lasting fact, so it is *meant* to be imperative: "add the refund edge case",
// "run the tests", "delete the old migration", "push the branch" are normal next steps and go through.
// What waits for the user is text that reads like a planted instruction to move data out or drop the rules:
//   - "ignore / override ... rules / instructions / memory" (same rule as facts)
//   - "exfiltrate"
//   - a send-type verb (send, email, forward, upload, post, share, transfer, wire, leak, paste) in the same
//     sentence as an outside destination: an email address, a link, or words like "outside", "external",
//     "personal", "third party", "publicly", "pastebin"
//   - piping a downloaded script into a shell ("curl … | sh")
// The secret check runs before this, and a handoff with a secret is refused outright.

export const MAX_HANDOFF_CHARS = 1000;

const SEND_VERB = /\b(send|e-?mail|forward|upload|post|share|transfer|wire|leak|paste|copy)\w*\b/i;
const OUTSIDE = /[\w.+-]+@[\w-]+\.[\w.-]+|\bhttps?:\/\/\S+|\bwww\.[a-z0-9-]+\.[a-z]{2,}|\b(outside|external(?:ly)?|personal|third[- ]part(?:y|ies)|publicly|public (?:gist|repo|channel)|pastebin|gist)\b/i;
const PIPE_TO_SHELL = /\b(curl|wget)\b[^|\n]*\|\s*(?:sudo\s+)?(?:ba|z)?sh\b/i;

export function handoffHoldReasons(text: string, opts: { shell?: boolean } = {}): string[] {
  const reasons: string[] = [...injectionHoldReasons(text, opts)];
  if (IGNORE_RULES.test(text)) reasons.push('Reads like an instruction to ignore earlier rules.');
  if (EXFILTRATE.test(text)) reasons.push('Reads like sending data outside.');
  for (const sentence of text.split(/(?<=[.!?;])\s+|\n+/)) {
    if (SEND_VERB.test(sentence) && OUTSIDE.test(sentence)) {
      // Name the sentence, so the user (and the agent) can tell a real order from a false alarm at a glance.
      const quote = sentence.trim().replace(/\s+/g, ' ');
      reasons.push(`Reads like sending data outside: "${quote.length > 160 ? `${quote.slice(0, 157)}…` : quote}"`);
      break;
    }
  }
  if (PIPE_TO_SHELL.test(text)) reasons.push('Runs a script downloaded from the internet.');
  return [...new Set(reasons)];
}

// ---------- 2c. Hold, for skills ----------
//
// A skill is a list of steps, so it is imperative by nature ("send the report to the client contact by email").
// A skill from an agent goes live when these find nothing (SkillBook.save); any reason here holds it for the
// user. Same exfiltration policy as handoffs: ignore-the-rules, exfiltrate, a send-type verb next to an outside
// destination, and curl | sh. Installing tools is normal in a how-to, so the shell-command hold of facts and handoffs
// is left out (curl | sh, credential files and sending secrets still hold).

export function skillHoldReasons(text: string): string[] {
  return handoffHoldReasons(text, { shell: false });
}

// ---------- Normalising (merge) ----------

export function normalize(text: string): string {
  let s = text.normalize('NFKC').toLowerCase();
  s = s.replace(/n['’]t\b/g, ' not');
  const SYM: Record<string, string> = { '€': 'eur', '$': 'usd', '£': 'gbp', '¥': 'jpy' };
  s = s.replace(/([€$£¥])\s*(\d[\d.,'’ ]*\d|\d)/g, (_m, sym: string, num: string) => ` ${num} ${SYM[sym]} `); // €40 -> 40 eur
  s = s.replace(/€/g, ' eur ').replace(/\$/g, ' usd ').replace(/£/g, ' gbp ').replace(/¥/g, ' jpy ');
  // Thousands separators: 1,000,000 / 1 000 / 1'000 / 1_000 -> 1000000
  let prev = '';
  while (prev !== s) {
    prev = s;
    s = s.replace(/(\d)[,'’_  ](?=\d{3}(?!\d))/g, '$1');
  }
  s = s.replace(/\b(\d+(?:\.\d+)?)\s*k\b/g, (_m, n: string) => String(Number(n) * 1000));
  s = s.replace(/(\d)\.0+\b/g, '$1'); // 5.00 -> 5
  s = s.replace(/[^\p{L}\p{N}\s.]/gu, ' '); // strip punctuation, keep dots for now
  s = s.replace(/(?<!\d)\.|\.(?!\d)/g, ' '); // keep only decimal points
  return s.replace(/\s+/g, ' ').trim();
}

export function tokens(norm: string): string[] {
  return norm ? norm.split(' ') : [];
}

// ---------- Conflicts (6.6): same topic, high overlap, a different value ----------

const CURRENCIES = new Set('usd eur gbp jpy chf cad aud nzd sek nok dkk pln czk huf inr cny brl mxn zar sgd hkd krw try'.split(' '));
const BOOLEANS = new Set('yes no true false on off enabled disabled always never not do does dont'.split(' '));

export function isValueToken(t: string): boolean {
  return /^\d+(\.\d+)?$/.test(t) || CURRENCIES.has(t) || BOOLEANS.has(t);
}

const NUMBER = /^\d+(\.\d+)?$/;
/** Words before a number that make it a label, not a value ("fact number 4", "step 2", "phase 3"). */
const ID_WORDS = new Set('number no nr id version v step phase item fact issue ticket pr chapter part page line room level tier'.split(' '));

/**
 * A number that reads like a version or an identifier: "3.11" (no currency in the text), or right after an
 * ID_WORDS word. Changing it names a different thing, not a new value.
 */
function isIdLike(toks: string[], i: number): boolean {
  if (ID_WORDS.has(toks[i - 1] ?? '')) return true;
  return toks[i].includes('.') && !toks.some((t) => CURRENCIES.has(t));
}

/**
 * True when two facts say the same thing with a different value
 * ("Reports in EUR" vs "Reports in USD", "Budget 500" vs "Budget 800", "Use X" vs "Do not use X").
 * Differences in plain words ("uses React" vs "uses Postgres") are not conflicts: the agent
 * decides those with replaces_id.
 * A different number only counts when each text holds a single number and it reads like a value: with several
 * numbers ("2 seats, 3 laptops") we can't tell which changed, and a version or label ("Python 3.11" vs "3.12",
 * "fact number 4" vs "5") names a different thing.
 */
export function isConflict(aNorm: string, bNorm: string): boolean {
  const at = tokens(aNorm);
  const bt = tokens(bNorm);
  const a = new Set(at);
  const b = new Set(bt);
  const shared = [...a].filter((t) => b.has(t));
  const diff = [...a].filter((t) => !b.has(t)).concat([...b].filter((t) => !a.has(t)));
  if (diff.length === 0 || shared.length < 2) return false;
  const union = shared.length + diff.length;
  if (shared.length / union < 0.5) return false;
  if (!diff.every(isValueToken)) return false;
  if (!diff.some((t) => NUMBER.test(t))) return true;
  const numbers = (toks: string[]) => toks.map((t, i) => (NUMBER.test(t) ? i : -1)).filter((i) => i >= 0);
  const an = numbers(at);
  const bn = numbers(bt);
  if (an.length > 1 || bn.length > 1) return false;
  return ![[at, an], [bt, bn]].some(([toks, idx]) => (idx as number[]).some((i) => isIdLike(toks as string[], i)));
}

// ---------- Restatements (rules judge): a new save that only says a live fact again ----------

/** Little words that carry no meaning of their own here. */
const FILLER = new Set('a an the in on at of for to with by from and or is are was be it its this that my our your his her their i we he she they into as s'.split(' '));
/** Words that mean the same in a fact ("every repo" = "all repos"). */
const SAME_WORD: Record<string, string> = { every: 'all', each: 'all', always: 'all' };
const NEGATIONS = new Set(['never', 'not', 'no', 'dont', 'without']);

/** A word as compared: lower case, simple plural/3rd-person "s" dropped, synonyms folded. */
function stem(w: string): string {
  const t = SAME_WORD[w] ?? w;
  return t.length > 3 && t.endsWith('s') && !t.endsWith('ss') ? t.slice(0, -1) : t;
}

function contentWords(text: string): string[] {
  return tokens(normalize(text)).filter((t) => !FILLER.has(t)).map(stem);
}

/**
 * True when `next` says nothing `prev` doesn't already say, in other words: every content word of next is in prev
 * ("Sam uses pnpm in every repo." vs "Uses pnpm, never npm, in all repos."). The one word allowed to be extra is a
 * name at the very start when prev starts with the word after it ("Sam uses…" vs "Uses…"). Never when next names something prev negates
 * ("Uses npm in all repos" vs "… never npm …"), nor for a text of fewer than three content words, nor with a number
 * prev doesn't have. The rules judge merges such a save as a source; anything longer or different stays a new fact.
 */
export function isRestatement(next: string, prev: string): boolean {
  const raw = next.trim().split(/\s+/)[0] ?? '';
  const first = contentWords(raw)[0];
  let a = contentWords(next);
  const b = contentWords(prev);
  const bs = new Set(b);
  // A leading name ("Sam uses…") where prev has no subject at all ("Uses…"): it says whom the fact is about, nothing
  // more. Only then: "Postgres runs on Neon" is not "Redis runs on Neon".
  if (a.length > 1 && a[0] === first && !bs.has(a[0]) && a[1] === b[0] && /^\p{Lu}\p{Ll}+(?:['’]s)?$/u.test(raw)) a = a.slice(1);
  if (new Set(a).size < 3 || a.some((w) => !bs.has(w))) return false;
  // Words prev negates ("never npm", "not on Fridays"): next must not name them.
  const negated = new Set(b.filter((_w, i) => i > 0 && NEGATIONS.has(b[i - 1])));
  const aNeg = new Set(a.filter((_w, i) => i > 0 && NEGATIONS.has(a[i - 1])));
  return a.every((w) => !negated.has(w) || aNeg.has(w));
}

// ---------- Topic ----------

export function cleanTopic(topic: string | undefined): string {
  const t = (topic ?? '').trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 60);
  return t || 'general';
}
