/**
 * How a passage the person attached to a run is shown to the analysts, and
 * how such passages keep a place when the analysts' material is cut to size.
 */

/** Shown to the analysts on a passage the person attached to the run and no search found. */
export const ATTACHED_CONTEXT_LINE =
  'Supplied by the person asking: this describes the subject of the request. It is not independent evidence.';

const BLOCK_START = /\n\n(?=\[CHUNK \d+\] ID: )/;

/**
 * The specialists read only the first `max` characters of the run's material.
 * Attached passages are added after the ones the searches found, so when the
 * found passages fill that space on their own, every attached passage is cut
 * off and the specialists analyse a subject they were told nothing about.
 *
 * Material that fits is returned as it is. Material that does not is put in
 * turn-about order, one found passage then one attached, so both kinds are
 * inside the part that is read. Each passage keeps its own number and id.
 */
export function keepAttachedWithinCap(context: string, max: number): string {
  if (context.length <= max) return context;
  const blocks = context.split(BLOCK_START);
  const attached: string[] = [];
  const found: string[] = [];
  for (const block of blocks) {
    (block.split('\n', 4).includes(ATTACHED_CONTEXT_LINE) ? attached : found).push(block);
  }
  if (attached.length === 0 || found.length === 0) return context;
  const ordered: string[] = [];
  for (let i = 0; i < Math.max(attached.length, found.length); i += 1) {
    if (i < found.length) ordered.push(found[i]);
    if (i < attached.length) ordered.push(attached[i]);
  }
  return ordered.join('\n\n');
}
