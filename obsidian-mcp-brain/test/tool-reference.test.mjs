import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { TOOL_DEFINITIONS } from '../lib/tool-definitions.mjs';
import { TOOL_TITLES } from '../lib/tool-titles.mjs';
import { renderToolReference } from '../lib/tool-reference.mjs';

const repoFile = (rel) => readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), 'utf8');

/** The rows of the table whose header starts with `| Tool |`, as { name, row }. */
function toolRows(markdown) {
  const lines = markdown.split('\n');
  const start = lines.findIndex(l => l.startsWith('| Tool |'));
  assert.notEqual(start, -1, 'no tool table');
  const rows = [];
  for (const line of lines.slice(start + 2)) {
    if (!line.startsWith('|')) break;
    const m = /^\| `([^`]+)` \|/.exec(line);
    assert.ok(m, `a row that does not start with a tool name: ${line.slice(0, 60)}`);
    rows.push({ name: m[1], row: line });
  }
  return rows;
}

describe('renderToolReference', () => {
  const page = renderToolReference(TOOL_DEFINITIONS, TOOL_TITLES);

  it('is a documentation page marked as generated', () => {
    assert.ok(page.startsWith('---\nlayout: docs\n'), page.slice(0, 40));
    assert.match(page, /npm run docs:tools/);
    assert.ok(page.endsWith('\n') && !page.endsWith('\n\n'));
  });

  it('has a section for every tool, in the order of the definitions, with its title', () => {
    const headings = [...page.matchAll(/^## `([^`]+)`$/gm)].map(m => m[1]);
    assert.deepEqual(headings, TOOL_DEFINITIONS.map(t => t.name));
    for (const tool of TOOL_DEFINITIONS) assert.ok(page.includes(`\nTitle: ${TOOL_TITLES[tool.name]}\n`), tool.name);
  });

  it('lists every parameter of every tool, with whether it is required', () => {
    for (const tool of TOOL_DEFINITIONS) {
      const section = page.split(/^## /m).find(s => s.startsWith(`\`${tool.name}\`\n`));
      assert.ok(section, tool.name);
      const required = new Set(tool.inputSchema.required ?? []);
      for (const param of Object.keys(tool.inputSchema.properties ?? {})) {
        const row = section.split('\n').find(l => l.startsWith(`| \`${param}\` |`));
        assert.ok(row, `${tool.name}: no row for ${param}`);
        assert.equal(row.split('|')[3].trim(), required.has(param) ? 'yes' : 'no', `${tool.name}.${param}`);
      }
    }
  });

  it('names the values of an enum, so every operation is listed', () => {
    for (const tool of TOOL_DEFINITIONS) {
      for (const [param, schema] of Object.entries(tool.inputSchema.properties ?? {})) {
        if (!schema.enum) continue;
        const section = page.split(/^## /m).find(s => s.startsWith(`\`${tool.name}\`\n`));
        const row = section.split('\n').find(l => l.startsWith(`| \`${param}\` |`));
        for (const value of schema.enum) assert.ok(row.includes(`\`${value}\``), `${tool.name}.${param}: ${value}`);
      }
    }
  });

  it('keeps prose lines within 80 characters and escapes what Markdown would read as HTML or emphasis', () => {
    for (const line of page.split('\n')) {
      if (line.startsWith('|')) continue;
      assert.ok(line.length <= 80, `${line.length}: ${line}`);
    }
    const outsideCode = page.split('\n').filter(l => !l.startsWith('---')).map(l => l.replace(/`[^`]*`/g, '')).join('\n');
    assert.ok(!/(?<!\\)</.test(outsideCode), 'an unescaped <');
    assert.ok(!/(^|[^\\|])\*/.test(outsideCode.replace(/\*\*[^*]+\*\*/g, '')), 'an unescaped *');
  });

  it('ends a description before the list of values, so the values are a sentence of their own', () => {
    const out = renderToolReference([{
      name: 'x', description: 'D', inputSchema: { type: 'object', properties: {
        a: { type: 'string', enum: ['u', 'v'], description: 'no full stop' },
        b: { type: 'string', enum: ['u'], description: 'has one.' },
        c: { type: 'string', enum: ['u'] },
      } },
    }], { x: 'X' });
    assert.match(out, /\| no full stop\. One of `u`, `v`\. \|/);
    assert.match(out, /\| has one\. One of `u`\. \|/);
    assert.match(out, /\| One of `u`\. \|/);
  });

  it('puts a pipe in a description in a table cell without ending the cell', () => {
    const out = renderToolReference([{
      name: 'x', description: 'D', inputSchema: { type: 'object', properties: { p: { type: 'string', description: 'a | b\nc' } } },
    }], { x: 'X' });
    const row = out.split('\n').find(l => l.startsWith('| `p` |'));
    assert.equal(row.split(/(?<!\\)\|/).length, 6, row);
    assert.ok(!row.includes('\n'));
  });
});

describe('the generated page', () => {
  it('is up to date: run `npm run docs:tools` after changing a tool', () => {
    const committed = repoFile('docs/tool-reference.md');
    assert.equal(committed, renderToolReference(TOOL_DEFINITIONS, TOOL_TITLES), 'docs/tool-reference.md is out of date; run `npm run docs:tools`');
  });
});

describe('the hand-written tool tables', () => {
  const tables = {
    'README.md': repoFile('README.md'),
    'obsidian-mcp-brain/README.md': repoFile('obsidian-mcp-brain/README.md'),
    'docs/tools.md': repoFile('docs/tools.md'),
  };
  const names = TOOL_DEFINITIONS.map(t => t.name);

  for (const [file, text] of Object.entries(tables)) {
    it(`${file} has a row for every tool and no other`, () => {
      assert.deepEqual(toolRows(text).map(r => r.name).sort(), [...names].sort());
    });

    it(`${file} names every operation in the row of a tool that has them`, () => {
      const rows = new Map(toolRows(text).map(r => [r.name, r.row]));
      for (const tool of TOOL_DEFINITIONS) {
        const operations = tool.inputSchema.properties?.operation?.enum;
        if (!operations) continue;
        for (const op of operations) assert.ok(rows.get(tool.name).includes(`\`${op}\``), `${tool.name}: ${op}`);
      }
    });
  }
});
