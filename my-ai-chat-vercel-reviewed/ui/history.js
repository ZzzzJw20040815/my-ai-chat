const DAY_MS = 86400000;
const startOfDay = date => new Date(date.getFullYear(), date.getMonth(), date.getDate());

/** Sidebar bucket for a chat, always derived from its last activity rather than a stored label. */
export function historyGroup(updatedAt, now = new Date()) {
  const date = new Date(updatedAt);
  if (Number.isNaN(date.getTime())) return 'Older';
  // Rounding absorbs the 23/25-hour days around daylight-saving changes.
  const days = Math.round((startOfDay(now) - startOfDay(date)) / DAY_MS);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days <= 7) return 'Previous 7 days';
  if (days <= 30) return 'Previous 30 days';
  return 'Older';
}

export function groupedHistory(chats, now = new Date()) {
  const groups = new Map();
  const newestFirst = [...chats].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  for (const chat of newestFirst) {
    const label = historyGroup(chat.updatedAt, now);
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(chat);
  }
  return [...groups];
}

export function chatMatches(chat, term) {
  if (!term) return true;
  const matches = text => typeof text === 'string' && text.toLowerCase().includes(term);
  return matches(chat.title) || chat.messages.some(message => matches(message.content)
    || message.variants?.some(variant => matches(variant.content)));
}

export const MAX_TITLE_LENGTH = 48;
/** First non-empty line of the opening message, without Markdown markers. Empty when nothing usable is left. */
export function titleFromMessage(content) {
  const line = String(content || '').split('\n')
    .map(text => text.replace(/^[\s#>*+-]+/, '').replace(/[*`]/g, '').replace(/\s+/g, ' ').trim()).find(Boolean) || '';
  const characters = [...line];
  return characters.length <= MAX_TITLE_LENGTH ? line : characters.slice(0, MAX_TITLE_LENGTH - 1).join('').trimEnd() + '…';
}
