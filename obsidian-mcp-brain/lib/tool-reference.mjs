// Renders the tool definitions (lib/tool-definitions.mjs) as a page of the documentation site, so
// the reference for each tool, its operations and its parameters is the server's own text. The
// page is written by scripts/generate-tool-reference.mjs and checked against this output by
// test/tool-reference.test.mjs; it is never edited by hand.

const WIDTH = 80;

/** Escapes what Markdown would read as HTML or emphasis, leaving code spans as they are. */
function escapeMarkdown(text) {
  return text
    .split(/(`[^`]*`)/)
    .map((part, i) => (i % 2 ? part : part.replace(/[\\<>*]/g, c => `\\${c}`)))
    .join('');
}

/**
 * Joins the text's words, separated by single spaces, into lines of at most WIDTH characters.
 * A word longer than WIDTH is kept whole on a line of its own.
 */
function wrap(text) {
  const lines = [];
  let line = '';
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (line && line.length + 1 + word.length > WIDTH) {
      lines.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  if (line) lines.push(line);
  return lines.join('\n');
}

/** A table cell: the text on one line, Markdown-escaped, with its pipes escaped. */
function cell(text) {
  return escapeMarkdown(text)
    .replace(/\s*\n\s*/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .trim();
}

/** The type of a parameter as a person reads it, e.g. `string` or `array of string`. */
function typeOf(schema) {
  if (schema.type === 'array') return `array of ${schema.items?.type ?? 'any'}`;
  return schema.type ?? 'any';
}

/**
 * One row of a tool's parameter table. An enum's values are appended to the description as "One of ...".
 * @param {string} name - The parameter's name.
 * @param {object} schema - The parameter's JSON Schema.
 * @param {Set<string>} required - The names the tool requires.
 * @returns {string} The Markdown table row.
 */
function parameterRow(name, schema, required) {
  const values = schema.enum ? `One of ${schema.enum.map(v => `\`${v}\``).join(', ')}.` : '';
  const text = (schema.description ?? '').trim();
  const sentence = text && !/[.!?]$/.test(text) ? `${text}.` : text;
  const description = cell([sentence, values].filter(Boolean).join(' '));
  return `| \`${name}\` | ${typeOf(schema)} | ${required.has(name) ? 'yes' : 'no'} | ${description} |`;
}

/**
 * The documentation page for a list of tool definitions.
 * @param {Array<{name: string, description: string, inputSchema: object}>} definitions
 * @param {Record<string, string>} titles  tool name to display title; a tool without one is shown by its name
 * @returns {string} the Markdown page, ending in one newline
 */
export function renderToolReference(definitions, titles) {
  const out = [
    '---',
    'layout: docs',
    'title: "Tool reference | obsidian-mcp-brain"',
    'nav_order: 6',
    '---',
    '',
    '## Tool reference',
    '',
    wrap('This page is generated from the tool definitions the server sends to a client. Do not edit it: change the definition and run `npm run docs:tools`. Every tool except `list-vaults` and `get-setup-status` takes a `vault` argument.'),
    '',
  ];
  for (const tool of definitions) {
    const properties = Object.entries(tool.inputSchema?.properties ?? {});
    const required = new Set(tool.inputSchema?.required ?? []);
    out.push(`## \`${tool.name}\``, '', `Title: ${titles[tool.name] ?? tool.name}`, '', wrap(escapeMarkdown(tool.description)), '');
    if (properties.length === 0) {
      out.push('Takes no parameters.', '');
      continue;
    }
    out.push('| Parameter | Type | Required | Description |', '| --- | --- | --- | --- |');
    for (const [name, schema] of properties) out.push(parameterRow(name, schema, required));
    out.push('');
  }
  return `${out.join('\n').replace(/\n+$/, '')}\n`;
}
