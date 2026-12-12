// The checks and the loop of the batch tool: one operation applied to a list of parameter sets.
// The envelope is checked as a whole before any item runs; running an item is the server's
// business, since each goes through the same dispatch as a single call.

import { normPath, moveDestination } from './access.mjs';
import { BATCH_OPERATIONS } from './tool-definitions.mjs';

/** Arguments that name files, which must be strings for the duplicate check to mean anything. */
const PATH_ARGS = ['folder', 'filename', 'newFolder', 'newFilename'];

/** The vault-relative paths an item names: its file, and for a move also where it goes. */
function itemFiles(operation, item) {
  const source = normPath(item.folder, item.filename);
  return new Set(operation === 'move-note' ? [source, moveDestination(item)] : [source]);
}

/**
 * Why a batch call is refused as a whole, or null when its items may run.
 * @param {object} args - The batch call's arguments.
 * @param {{maxItems: number, maxBytes: number, itemProblem: (item: object) => string|null}} options
 *   itemProblem says what is wrong with one item's arguments, as for a single call.
 * @returns {string|null} The refusal message, or null when every item may run.
 */
export function batchProblem(args, { maxItems, maxBytes, itemProblem }) {
  const { operation, items, stopOnError } = args;
  if (!BATCH_OPERATIONS.includes(operation)) return `operation must be one of ${BATCH_OPERATIONS.join(', ')}`;
  if (stopOnError !== undefined && typeof stopOnError !== 'boolean') return 'stopOnError must be true or false';
  if (!Array.isArray(items) || items.length === 0) return 'items must be a list with at least one item';
  const bytes = Buffer.byteLength(JSON.stringify(args));
  if (items.length > maxItems || bytes > maxBytes) {
    return `Batch too large: ${items.length} items and ${bytes} bytes. The caps are batchMaxItems=${maxItems} and `
      + `batchMaxBytes=${maxBytes}; split the batch. Nothing was done.`;
  }
  const seen = new Map();
  for (const [index, item] of items.entries()) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return `item ${index} is not an object`;
    if (Object.hasOwn(item, 'vault')) return `item ${index} names a vault: vault belongs to the batch, not to an item`;
    const notText = PATH_ARGS.find(k => item[k] !== undefined && item[k] !== null && typeof item[k] !== 'string');
    if (notText) return `item ${index}: ${notText} must be a string`;
    const problem = itemProblem(item);
    if (problem) return `item ${index}: ${problem}`;
    for (const file of itemFiles(operation, item)) {
      if (seen.has(file)) {
        return `Multiple operations on the same file are not accepted in one batch: ${file} is named by items `
          + `${seen.get(file)} and ${index}. Nothing was done.`;
      }
      seen.set(file, index);
    }
  }
  return null;
}

/**
 * Runs the items one after another, in order.
 * @param {object[]} items
 * @param {(item: object) => Promise<{ok: boolean, text: string}>} run - Runs one item.
 * @param {boolean} stopOnError - Stop at the first failure.
 * @returns {Promise<Array<{index: number, ok: boolean, result?: string, error?: string}>>}
 *   One entry for every item, those not attempted included.
 */
export async function runBatch(items, run, stopOnError) {
  const results = [];
  let failedAt = null;
  for (const [index, item] of items.entries()) {
    if (failedAt !== null) {
      results.push({ index, ok: false, error: `Not attempted: the batch stopped at item ${failedAt}` });
      continue;
    }
    const { ok, text } = await run(item);
    results.push(ok ? { index, ok, result: text } : { index, ok, error: text });
    if (!ok && stopOnError) failedAt = index;
  }
  return results;
}
