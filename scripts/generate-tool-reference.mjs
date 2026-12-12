// Writes docs/tool-reference.md from the tool definitions and their titles. Run it with
// `npm run docs:tools` after changing a tool's name, description, parameters or title.
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { TOOL_DEFINITIONS } from '../obsidian-mcp-brain/lib/tool-definitions.mjs';
import { TOOL_TITLES } from '../obsidian-mcp-brain/lib/tool-titles.mjs';
import { renderToolReference } from '../obsidian-mcp-brain/lib/tool-reference.mjs';

const target = fileURLToPath(new URL('../docs/tool-reference.md', import.meta.url));
writeFileSync(target, renderToolReference(TOOL_DEFINITIONS, TOOL_TITLES));
console.log(`wrote ${target}`);
