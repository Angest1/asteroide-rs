/** Chat ordering (SRP: what is shown where, as pure decisions; no DOM). */

const GROUPED = new Set(['tool', 'command', 'file', 'reasoning']);

/**
 * Indexes of the messages in the order they are shown. While a turn runs, the reply of a stage that is still working
 * sits below everything else of that turn, so a stage that finished beside it is read above the one still moving.
 */
export function displayOrder(messages, active) {
  const lastUser = messages.findLastIndex((message) => message.role === 'user');
  const running = (message, index) => active && index > lastUser && message.role === 'agent' && !!message.streaming;
  const order = messages.map((_, index) => index);
  return [...order.filter((index) => !running(messages[index], index)), ...order.filter((index) => running(messages[index], index))];
}

/**
 * The steps of a turn as blocks. Consecutive actions form one group, and a thought between two actions belongs to
 * that group: a harness that thinks before every command would otherwise cut the turn into one box per step, while
 * one that does not report its thinking shows a single group. A thought with no action beside it stays on its own.
 */
export function stepBlocks(items) {
  const blocks = [];
  for (const item of items) {
    const kind = item.segment.kind;
    const last = blocks.at(-1);
    if (!GROUPED.has(kind)) blocks.push({ kind, items: [item] });
    else if (last?.kind === 'group') last.items.push(item);
    else blocks.push({ kind: 'group', items: [item] });
  }
  return blocks.flatMap((block) => (block.kind === 'group' && block.items.every((item) => item.segment.kind === 'reasoning')
    ? block.items.map((item) => ({ kind: 'reasoning', items: [item] }))
    : [block]));
}
