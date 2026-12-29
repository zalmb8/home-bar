// Documentation checker (`npm run docs:check`). Zero dependencies.
// Checks relative links and heading anchors, `.claude/rules` frontmatter, the ADR index, and that permanent
// docs never link to the ephemeral `docs/plans/`. Exit 0: all good. Exit 1: problems, one `file:line` each.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT_DOCS = ["AGENTS.md", "CLAUDE.md", "README.md"];
const RULES_DIR = ".claude/rules";
const ADR_DIR = "docs/decisions";
const ADR_INDEX = `${ADR_DIR}/README.md`;
const PLANS_DIR = "docs/plans";
// Untracked output and dependencies: a rule glob that only matches these is dead.
const SKIPPED_DIRS = new Set([".git", "node_modules", ".local-media", ".local-import", ".next", "dist", "coverage", "playwright-report", "test-results"]);

/**
 * Every file under `dir`, as `/`-separated paths relative to `rootDir`.
 * @param {string} rootDir
 * @param {string} [dir]
 * @returns {string[]}
 */
function listFiles(rootDir, dir = "") {
  const absolute = path.join(rootDir, dir);
  if (!existsSync(absolute)) return [];
  return readdirSync(absolute, { withFileTypes: true }).flatMap((entry) => {
    const relative = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return SKIPPED_DIRS.has(entry.name) ? [] : listFiles(rootDir, relative);
    return [relative];
  });
}

/**
 * Blanks frontmatter and fenced code blocks, keeping the line count.
 * @param {string} text
 */
function blankBlocks(text) {
  const lines = text.split(/\r?\n/);
  if (lines[0] === "---") {
    const end = lines.indexOf("---", 1);
    if (end > 0) lines.fill("", 0, end + 1);
  }
  /** @type {string | null} */
  let fence = null;
  return lines.map((line) => {
    const match = /^[\s>]*(?:(?:[-*+]|\d+[.)])\s+)?(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      // A closing fence uses the same character, is at least as long and has no info string.
      if (match?.[1]?.startsWith(fence) && match[2]?.trim() === "") fence = null;
      return "";
    }
    // A backtick fence's info string cannot contain a backtick; such a line is inline code.
    if (match?.[1] && !(match[1].startsWith("`") && match[2]?.includes("`"))) {
      fence = match[1];
      return "";
    }
    return line;
  });
}

/**
 * Blanks inline code spans. A span may wrap lines but never leaves its paragraph, list item or table row.
 * @param {string[]} lines
 */
function blankCodeSpans(lines) {
  const blocks = lines.join("\n").split(/(\n(?=[ \t]*(?:\n|#|\||>?[ \t]*(?:[-*+]|\d+[.)])[ \t])))/);
  return blocks
    .map((block) =>
      block.replace(/(?<![\\`])(`+)(?!`)([\s\S]*?[^`])\1(?!`)/g, (span) => span.replace(/[^\n]/g, " ")),
    )
    .join("");
}

/**
 * The destination that starts at `start`, just after `](`. Parentheses may nest, as in `app/(gate)/page.tsx`.
 * @param {string} text
 * @param {number} start
 */
function readDestination(text, start) {
  const angled = /^[ \t]*\n?[ \t]*<([^<>\n]*)>/.exec(text.slice(start));
  if (angled) return angled[1] ?? "";
  let index = start;
  while (/\s/.test(text[index] ?? "")) index += 1;
  const from = index;
  for (let depth = 0; index < text.length && !/\s/.test(text[index] ?? ""); index += 1) {
    if (text[index] === "(") depth += 1;
    else if (text[index] === ")") {
      if (depth === 0) break;
      depth -= 1;
    }
  }
  return text.slice(from, index);
}

/**
 * Inline links, images and reference definitions outside code.
 * @param {string} text
 * @returns {{ target: string, line: number }[]}
 */
function extractLinks(text) {
  const masked = blankCodeSpans(blankBlocks(text));
  const lineAt = (/** @type {number} */ index) => masked.slice(0, index).split("\n").length;
  const inline = [...masked.matchAll(/(?<!\\)\]\(/g)].map((match) => ({
    target: readDestination(masked, match.index + 2),
    line: lineAt(match.index),
  }));
  const definitions = [...masked.matchAll(/^ {0,3}\[(?!\^)[^\]\n]+\]:[ \t]*<?([^\s>]+)/gm)].map((match) => ({
    target: match[1] ?? "",
    line: lineAt(match.index),
  }));
  return [...inline, ...definitions].filter((link) => link.target !== "");
}

/**
 * The anchors GitHub gives a Markdown file: heading slugs, plus explicit `id` and `name` attributes.
 * @param {string} text
 */
function anchorsOf(text) {
  const lines = blankBlocks(text);
  /** @type {Set<string>} */
  const anchors = new Set();
  /** @type {Map<string, number>} */
  const seen = new Map();
  const addHeading = (/** @type {string} */ heading) => {
    /** @type {string[]} */
    const code = [];
    const plain = heading
      .replace(/(`+)(.+?)\1/g, (_, __, content) => `\0${code.push(content) - 1}\0`)
      .replace(/!?\[([^\]]*)\](?:\([^)]*(?:\([^)]*\)[^)]*)*\)|\[[^\]]*\])/g, "$1")
      .replace(/<!--.*?-->|<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?>/g, "")
      .replace(/(?<![\p{L}\p{N}])(_{1,2})(?=\S)(.+?)(?<=\S)\1(?![\p{L}\p{N}])/gu, "$2")
      // NUL cannot occur in a heading, so it safely marks where a code span was.
      .replace(/\0(\d+)\0/g, (_, index) => code[Number(index)] ?? "");
    const slug = plain
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "")
      .replace(/ /g, "-");
    let unique = slug;
    for (let count = seen.get(slug) ?? 0; anchors.has(unique); ) unique = `${slug}-${(count += 1)}`;
    seen.set(slug, unique === slug ? 0 : Number(unique.slice(slug.length + 1)));
    anchors.add(unique);
  };
  lines.forEach((line, index) => {
    const atx = /^ {0,3}#{1,6}(?:[ \t]+(.*?))??(?:[ \t]+#+)?[ \t]*$/.exec(line);
    if (atx) addHeading(atx[1] ?? "");
    else if (/^ {0,3}(?:=+|-+)[ \t]*$/.test(line)) {
      const previous = lines[index - 1] ?? "";
      if (/^ {0,3}(?![#>|\-*+ ]|\d+[.)] )\S/.test(previous)) addHeading(previous);
    }
  });
  for (const match of blankCodeSpans(lines).matchAll(/<[a-z][^>]*?\s(?:id|name)=["']([^"']+)["']/gi)) {
    anchors.add(match[1] ?? "");
  }
  return anchors;
}

/**
 * Whether the path exists with exactly this spelling: macOS ignores case, but CI and GitHub do not.
 * @param {string} rootDir
 * @param {string} relative
 */
function existsExactly(rootDir, relative) {
  let current = rootDir;
  for (const segment of relative.split("/").filter(Boolean)) {
    if (!existsSync(current) || !statSync(current).isDirectory()) return false;
    if (!readdirSync(current).includes(segment)) return false;
    current = path.join(current, segment);
  }
  return true;
}

/** @param {string} value */
function decode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * A rule glob as a regular expression over root-relative paths. Supports `**`, `*`, `?`, `[...]` and `{a,b}`.
 * Parentheses are literal, so Next.js route groups such as `(gate)` match their directory.
 * @param {string} glob
 */
function globToRegExp(glob) {
  let source = "";
  let braces = 0;
  const tokens = glob.replace(/^(?:\.?\/)+/, "").match(/\*\*\/|\*\*|\[[^\]/]+\]|[\s\S]/g) ?? [];
  for (const token of tokens) {
    if (token === "**/") source += "(?:[^/]*/)*";
    else if (token === "**") source += ".*";
    else if (token === "*") source += "[^/]*";
    else if (token === "?") source += "[^/]";
    else if (token.length > 1) source += token.replace(/^\[!/, "[^").replace(/\\/g, "\\\\");
    else if (token === "{") {
      braces += 1;
      source += "(?:";
    } else if (token === "}" && braces > 0) {
      braces -= 1;
      source += ")";
    } else if (token === "," && braces > 0) source += "|";
    else source += token.replace(/[$()+.[\]^{|}\\]/, "\\$&");
  }
  return new RegExp(`^${source}$`);
}

/**
 * One YAML string, or null when YAML would not read it as a plain or quoted string.
 * @param {string} raw
 */
function yamlString(raw) {
  const quoted = /^(?:"([^"\\]*)"|'([^']*)')(?:\s+#.*)?$/.exec(raw);
  if (quoted) return quoted[1] ?? quoted[2] ?? "";
  const plain = raw.replace(/\s+#.*$/, "").trim();
  // These open an alias, collection, tag or other construct, or make the line a mapping.
  return /^["'*&{}[\]|>!%@`#]|:(?:\s|$)/.test(plain) ? null : plain;
}

/**
 * Validates a rule file's frontmatter. Only the small YAML subset the rules need is accepted.
 * @param {string} text
 * @returns {{ problems: { line: number, message: string }[], globs: { line: number, glob: string }[] }}
 */
function parseRule(text) {
  /** @type {{ line: number, message: string }[]} */
  const problems = [];
  /** @type {{ line: number, glob: string }[]} */
  const globs = [];
  const problem = (/** @type {number} */ line, /** @type {string} */ message) => problems.push({ line, message });
  const lines = text.split(/\r?\n/);
  const end = lines.indexOf("---", 1);
  if (lines[0] !== "---" || end < 0) {
    problem(1, "missing `---` frontmatter at the top of the rule file");
    return { problems, globs };
  }
  const addGlob = (/** @type {number} */ line, /** @type {string} */ raw) => {
    const glob = yamlString(raw.trim());
    if (glob === null) problem(line, `invalid YAML string in \`paths\` (quote the glob): ${raw.trim()}`);
    else if (glob.trim() === "") problem(line, "`paths` holds an empty string");
    else globs.push({ line, glob });
  };
  let pathsLine = 0;
  let inList = false;
  let inUnknown = false;
  /** @type {string | null} */
  let indent = null;
  for (let index = 1; index < end; index += 1) {
    const content = lines[index] ?? "";
    const line = index + 1;
    if (/^\s*(?:#.*)?$/.test(content)) continue;
    const item = /^( *)-(?:\s+(.*))?$/.exec(content);
    const key = /^([^\s:#-][^:]*):(?:\s+(.*))?$/.exec(content);
    if (inUnknown && /^(?:\s|-)/.test(content)) continue;
    inUnknown = false;
    if (inList && item && (indent === null || item[1] === indent)) {
      indent = item[1] ?? "";
      addGlob(line, item[2] ?? "");
    } else if (key) {
      inList = false;
      const [, name = "", value = ""] = key;
      if (name !== "paths") {
        inUnknown = true;
        problem(line, `unknown frontmatter key \`${name}\` (only \`paths\` is allowed)`);
      } else if (pathsLine) problem(line, "duplicate `paths` key");
      else {
        pathsLine = line;
        const rest = value.replace(/^#.*$/, "").trim();
        const flow = /^\[(.*)\](?:\s+#.*)?$/.exec(rest);
        if (rest === "") inList = true;
        else if (flow) {
          for (const part of flow[1]?.match(/(?:"[^"]*"|'[^']*'|\{[^}]*\}|[^,])+/g) ?? []) {
            // Unquoted braces and brackets are YAML flow syntax, not part of the string.
            if (/^\s*[^"'\s].*[{}[\]]/.test(part)) problem(line, "quote the glob in a [...] list");
            else addGlob(line, part);
          }
        } else problem(line, "`paths` must be a list");
      }
    } else problem(line, `invalid frontmatter line: ${content.trim()}`);
  }
  if (problems.length === 0) {
    if (!pathsLine) problem(1, "frontmatter has no `paths` key");
    else if (globs.length === 0) problem(pathsLine, "`paths` must be a non-empty list");
  }
  return { problems, globs };
}

/**
 * @param {string} rootDir
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function checkDocs(rootDir) {
  const root = path.resolve(rootDir);
  /** @type {string[]} */
  const errors = [];
  const report = (/** @type {string} */ file, /** @type {number} */ line, /** @type {string} */ message) =>
    errors.push(`${file}:${line}: ${message}`);
  const read = (/** @type {string} */ file) => readFileSync(path.join(root, file), "utf8");

  const files = listFiles(root);
  if (!files.includes("AGENTS.md")) report("AGENTS.md", 1, "not found; run from the repository root");
  const rules = files.filter((file) => file.startsWith(`${RULES_DIR}/`) && file.endsWith(".md"));
  const docs = [
    ...ROOT_DOCS.filter((file) => files.includes(file)),
    ...rules,
    ...files.filter((file) => file.startsWith("docs/") && file.endsWith(".md")),
  ];
  /** @type {Set<string>} */
  const indexed = new Set();

  for (const file of docs) {
    for (const { target, line } of extractLinks(read(file))) {
      if (/^(?:https?:|mailto:|\/\/)/i.test(target)) continue;
      const [beforeHash = "", ...hash] = target.split("#");
      const linkPath = decode(beforeHash.split("?")[0] ?? "");
      const anchor = decode(hash.join("#"));
      // As on GitHub, a leading `/` means the repository root and a bare `#anchor` the same file.
      const absolute =
        linkPath === ""
          ? path.join(root, file)
          : linkPath.startsWith("/")
            ? path.join(root, linkPath)
            : path.resolve(root, path.dirname(file), linkPath);
      const relative = path.relative(root, absolute).split(path.sep).join("/");

      if (relative === ".." || relative.startsWith("../") || path.isAbsolute(relative)) {
        report(file, line, `link escapes the repository: ${target}`);
        continue;
      }
      if (!file.startsWith(`${PLANS_DIR}/`) && (relative === PLANS_DIR || relative.startsWith(`${PLANS_DIR}/`))) {
        report(file, line, `permanent doc links into ephemeral ${PLANS_DIR}/: ${target}`);
        continue;
      }
      if (!existsExactly(root, relative)) {
        report(file, line, `broken link, no such file: ${target}`);
        continue;
      }
      if (file === ADR_INDEX) indexed.add(relative);
      if (anchor && relative.endsWith(".md") && !anchorsOf(read(relative)).has(anchor)) {
        report(file, line, `broken anchor, no matching heading: ${target}`);
      }
    }
  }

  for (const file of rules) {
    const { problems, globs } = parseRule(read(file));
    for (const { line, message } of problems) report(file, line, message);
    for (const { line, glob } of globs) {
      let pattern;
      try {
        pattern = globToRegExp(glob);
      } catch {
        report(file, line, `invalid glob: ${glob}`);
        continue;
      }
      if (!files.some((candidate) => pattern.test(candidate))) report(file, line, `glob matches no file: ${glob}`);
    }
  }

  // An index link to a missing ADR is already reported above as a broken link.
  for (const file of files) {
    if (path.posix.dirname(file) !== ADR_DIR || !/^ADR-.*\.md$/.test(path.posix.basename(file))) continue;
    if (!indexed.has(file)) report(file, 1, `ADR is not linked in ${ADR_INDEX}`);
  }

  return { ok: errors.length === 0, errors };
}

if (process.argv[1] && import.meta.url.startsWith("file:") && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { ok, errors } = checkDocs(process.cwd());
  for (const error of errors) console.error(error);
  console.log(ok ? "docs:check passed" : `docs:check found ${errors.length} problem(s)`);
  process.exitCode = ok ? 0 : 1;
}
