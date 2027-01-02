import { DEFAULT_MODEL } from '../shared/models.js';
import { isManualContinuationPrompt, manualContinuationAnchor } from '../shared/story-runtime.js';
import { isPicture } from '../shared/attachments.js';
import { IMAGE_CONTEXT_NOTE, storedImageFields } from '../shared/image.js';
import { storedWebSearchFields } from '../shared/web-search.js';
export function uniqueId(source = crypto) {
  if (typeof source.randomUUID === 'function') return source.randomUUID();
  // getRandomValues also works in the HTTP development preview.
  const bytes = source.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64; bytes[8] = (bytes[8] & 63) | 128;
  const hex = [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-');
}
/** Message: stable UUID, role, Markdown content, ISO createdAt, status, model, feedback.
 * Chat: stable UUID, title, model, createdAt/updatedAt, folderId and messages. */
export function createMessage(role, content = '', model = null) {
  return { id: uniqueId(), role, content, createdAt: new Date().toISOString(),
    status: 'complete', model: role === 'assistant' ? model : null, feedback: null };
}
function responseVariant(message) {
  return {
    id: message.id,
    content: message.content,
    createdAt: message.createdAt,
    status: message.status,
    model: message.model,
    feedback: message.feedback ?? null,
    ...(message.updatedAt ? { updatedAt: message.updatedAt } : {}),
    ...(typeof message.error === 'string' ? { error: message.error } : {}),
    ...(typeof message.notice === 'string' ? { notice: message.notice } : {}),
    ...(['complete', 'max_tokens'].includes(message.completionReason) ? { completionReason: message.completionReason } : {}),
    ...(typeof message.activeChildUserId === 'string' ? { activeChildUserId: message.activeChildUserId } : {}),
    ...storedWebSearchFields(message),
    ...storedImageFields(message),
  };
}
export function activeAssistantVariant(message) {
  if (message?.role !== 'assistant' || !Array.isArray(message.variants) || !message.variants.length) return message;
  return message.variants.find(variant => variant.id === message.activeVariantId) || message.variants[0];
}
export function ensureAssistantVariants(message) {
  if (message?.role !== 'assistant') throw new Error('Assistant message required');
  if (!Array.isArray(message.variants) || !message.variants.length) {
    const legacyVariant = responseVariant(message);
    message.variants = [legacyVariant];
    message.activeVariantId = legacyVariant.id;
    delete message.activeChildUserId;
  } else if (!message.variants.some(variant => variant.id === message.activeVariantId)) {
    message.activeVariantId = message.variants[0].id;
  }
  if (Array.isArray(message.variants) && message.variants.length) delete message.activeChildUserId;
  return message.variants;
}
export function addAssistantVariant(message, variantMessage) {
  const variants = ensureAssistantVariants(message);
  const variant = responseVariant(variantMessage);
  variants.push(variant);
  message.activeVariantId = variant.id;
  return variant;
}
export function assistantVariantById(message, variantId) {
  if (!Array.isArray(message?.variants) || !message.variants.length) return message?.id === variantId ? message : null;
  return message.variants.find(variant => variant.id === variantId) || null;
}
export function assistantVariants(message) {
  if (message?.role !== 'assistant') return [];
  return Array.isArray(message.variants) && message.variants.length ? message.variants : [message];
}
export function userChildrenForParent(chat, parentVariantId) {
  ensureBranchLineage(chat);
  return chat.messages.filter(message => message.role === 'user'
    && (message.parentVariantId ?? null) === (parentVariantId ?? null));
}
function assistantVariantOwner(chat, variantId) {
  for (const message of chat.messages) {
    if (message.role !== 'assistant') continue;
    const variant = assistantVariantById(message, variantId);
    if (variant) return variant;
  }
  return null;
}
export function activeUserChild(chat, parentVariantId) {
  const children = userChildrenForParent(chat, parentVariantId);
  if (!children.length) return null;
  const selectedId = parentVariantId == null
    ? chat.activeRootUserId
    : assistantVariantOwner(chat, parentVariantId)?.activeChildUserId;
  return children.find(message => message.id === selectedId) || children[0];
}
export function selectUserChild(chat, userId) {
  ensureBranchLineage(chat);
  const user = chat.messages.find(message => message.role === 'user' && message.id === userId);
  if (!user) return false;
  const parentVariantId = user.parentVariantId ?? null;
  if (!userChildrenForParent(chat, parentVariantId).some(message => message.id === user.id)) return false;
  if (parentVariantId == null) chat.activeRootUserId = user.id;
  else {
    const parent = assistantVariantOwner(chat, parentVariantId);
    if (!parent) return false;
    parent.activeChildUserId = user.id;
  }
  return true;
}
export function userSiblingTurns(chat, user) {
  if (user?.role !== 'user' || user.kind === 'runtime-control') return [];
  return userChildrenForParent(chat, user.parentVariantId ?? null)
    .filter(message => message.kind !== 'runtime-control');
}
export function sanitizeUserChildSelections(chat) {
  ensureBranchLineage(chat);
  if (typeof chat.activeRootUserId !== 'string'
    || !userChildrenForParent(chat, null).some(message => message.id === chat.activeRootUserId)) {
    delete chat.activeRootUserId;
  }
  for (const message of chat.messages) {
    if (message.role !== 'assistant') continue;
    if (Array.isArray(message.variants) && message.variants.length) delete message.activeChildUserId;
    for (const variant of assistantVariants(message)) {
      if (typeof variant.activeChildUserId !== 'string'
        || !userChildrenForParent(chat, variant.id).some(user => user.id === variant.activeChildUserId)) {
        delete variant.activeChildUserId;
      }
    }
  }
  return chat;
}
// Older chats are linear. Missing lineage is inferred from the immediately preceding
// user/assistant sequence; explicit lineage on branched chats is never overwritten.
export function ensureBranchLineage(chat) {
  let precedingUser = null;
  let precedingVariantId = null;
  for (const message of chat.messages) {
    if (message.role === 'user') {
      if (!Object.hasOwn(message, 'parentVariantId')) message.parentVariantId = precedingVariantId;
      precedingUser = message;
      precedingVariantId = null;
      continue;
    }
    if (!Object.hasOwn(message, 'parentUserId')) message.parentUserId = precedingUser?.id || null;
    precedingVariantId = activeAssistantVariant(message)?.id || null;
  }
  return chat;
}
export function visibleConversationPath(chat) {
  ensureBranchLineage(chat);
  const path = [];
  let user = activeUserChild(chat, null);
  const visited = new Set();
  while (user && !visited.has(user.id)) {
    visited.add(user.id);
    path.push(user);
    const assistant = chat.messages.find(message => message.role === 'assistant' && message.parentUserId === user.id);
    if (!assistant) break;
    path.push(assistant);
    const variantId = activeAssistantVariant(assistant)?.id;
    user = activeUserChild(chat, variantId);
  }
  return path;
}
export function visibleAssistantTurn(chat, messageId) {
  return visibleConversationPath(chat).find(message => message.role === 'assistant' && message.id === messageId) || null;
}
/** The picture a new request would edit: the latest one on the branch that is showing, made or uploaded. */
export function latestVisibleImage(chat) {
  return visibleConversationPath(chat).flatMap(message => message.role === 'assistant'
    ? activeAssistantVariant(message)?.image || [] : (message.attachments || []).filter(isPicture)).at(-1) || null;
}
/** True while the newest request on the branch that is showing asked for a picture. */
export function lastRequestWasImage(chat) {
  return !!visibleConversationPath(chat).filter(message => message.role === 'user').at(-1)?.imageRequest;
}
/** Every picture and file of a chat, on all its branches. */
export function chatAssetIds(chat) {
  const ids = chat.messages.flatMap(message => [message, ...(message.variants || [])])
    .flatMap(item => [item.image?.id, ...(item.attachments || []).map(attachment => attachment.id)]);
  return [...new Set(ids.filter(Boolean))];
}
export function removeUserDescendants(chat, userId) {
  ensureBranchLineage(chat);
  const removed = new Set();
  const pendingUsers = [userId];
  for (let cursor = 0; cursor < pendingUsers.length; cursor++) {
    const parentUserId = pendingUsers[cursor];
    const turns = chat.messages.filter(message => message.role === 'assistant' && message.parentUserId === parentUserId);
    for (const turn of turns) {
      removed.add(turn.id);
      const variantIds = new Set(assistantVariants(turn).map(variant => variant.id));
      for (const child of chat.messages) {
        if (child.role === 'user' && variantIds.has(child.parentVariantId) && !removed.has(child.id)) {
          removed.add(child.id);
          pendingUsers.push(child.id);
        }
      }
    }
  }
  chat.messages = chat.messages.filter(message => !removed.has(message.id));
  return removed;
}
export function formatLocalChatTitle(createdAt) {
  const date = new Date(createdAt);
  if (Number.isNaN(date.getTime())) return 'New conversation';
  const part = value => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${part(date.getMonth() + 1)}-${part(date.getDate())} ${part(date.getHours())}:${part(date.getMinutes())}`;
}
export function createChat(model = DEFAULT_MODEL) {
  const createdAt = new Date().toISOString();
  return { id: uniqueId(), title: 'New conversation', model, folderId: null, createdAt, updatedAt: createdAt,
    group: 'Today', messages: [], draft: '', scrollTop: 0, demo: false, titleInitialized: false,
    storyRuntime: { version: 1, stability: 'balanced', transitions: [] } };
}
const RETAINED_PARTIAL_STATUSES = new Set(['error', 'interrupted', 'incomplete', 'blocked']);
const assistantBody = variant => variant?.image ? IMAGE_CONTEXT_NOTE : typeof variant?.content === 'string' ? variant.content : '';
const hasAssistantBody = variant => assistantBody(variant).trim().length > 0;
const isRetainedPartial = variant => hasAssistantBody(variant) && RETAINED_PARTIAL_STATUSES.has(variant.status);
function contextUser(message) {
  return { id: message.id, role: 'user', content: message.content, status: 'complete',
    ...(message.attachments?.length ? { attachments: message.attachments } : {}) };
}
function contextAssistant(variant, status = variant.status) {
  return { id: variant.id, role: 'assistant', content: assistantBody(variant), status,
    ...(variant.image ? { attachments: [{ name: '生成的图片', ...variant.image }] } : {}) };
}
function appendAssistant(result, variant, status) {
  const reply = contextAssistant(variant, status);
  if (result.at(-1)?.role === 'assistant') {
    result.at(-1).content += '\n\n' + reply.content;
    result.at(-1).status = reply.status === 'complete' ? 'complete' : reply.status;
    if (reply.attachments) result.at(-1).attachments = [...(result.at(-1).attachments || []), ...reply.attachments];
    return;
  }
  result.push(reply);
}
// Complete turns stay in context. A safety block, stream failure, or other
// interruption also stays when it already has real text. User-stopped partials
// stay out until this request explicitly continues them. Warnings are not content.
export function contextFor(chat, userId, contextLimit = 'all', options = {}) {
  const visibleMessages = visibleConversationPath(chat);
  const end = visibleMessages.findIndex(message => message.id === userId && message.role === 'user');
  if (end < 0) throw new Error('Message not found');
  const result = [];
  for (let index = 0; index <= end; index++) {
    const user = visibleMessages[index];
    if (user.role !== 'user' || user.status !== 'complete') continue;
    if (user.kind === 'runtime-control') {
      if (index === end) {
        if (options.clientContinuationAnchor && user.runtimeAction === 'continue_incomplete') {
          result.push({ id: user.id, role: 'user', content: manualContinuationAnchor(), status: 'complete' });
        }
        break;
      }
      const assistant = visibleMessages[index + 1];
      const activeVariant = activeAssistantVariant(assistant);
      if (assistant?.role === 'assistant' && (activeVariant?.status === 'complete' ? hasAssistantBody(activeVariant) : isRetainedPartial(activeVariant))) {
        appendAssistant(result, activeVariant, activeVariant.status === 'complete' ? 'complete' : activeVariant.status);
        index++;
      }
      continue;
    }
    if (index === end) {
      const assistant = visibleMessages[index - 1];
      const variant = activeAssistantVariant(assistant);
      const parent = visibleMessages[index - 2];
      if (isManualContinuationPrompt(user.content) && assistant?.role === 'assistant' && parent?.role === 'user'
        && parent.kind !== 'runtime-control' && variant?.status === 'stopped' && hasAssistantBody(variant)
        && result.at(-1)?.id !== variant.id) {
        result.push(contextUser(parent), contextAssistant(variant, 'interrupted'));
      }
      result.push(contextUser(user));
      break;
    }
    const assistant = visibleMessages[index + 1];
    const activeVariant = activeAssistantVariant(assistant);
    if (assistant?.role === 'assistant' && (activeVariant?.status === 'complete' ? hasAssistantBody(activeVariant) : isRetainedPartial(activeVariant))) {
      result.push(contextUser(user), contextAssistant(activeVariant, activeVariant.status === 'complete' ? 'complete' : activeVariant.status));
      index++;
    } else if (assistant?.role === 'assistant' && visibleMessages[index + 2]?.kind === 'runtime-control') {
      const control = visibleMessages[index + 2];
      const continuation = visibleMessages[index + 3];
      const continuationVariant = activeAssistantVariant(continuation);
      if (control.runtimeAction === 'continue_incomplete' && hasAssistantBody(activeVariant) && control.id === userId) {
        // Only an explicit continue_incomplete request may promote this immediate
        // user-stopped partial into request-scoped context.
        result.push(contextUser(user), contextAssistant(activeVariant, 'complete'));
        index++;
      } else if (control.runtimeAction === 'continue_incomplete' && hasAssistantBody(activeVariant)
        && continuation?.role === 'assistant' && hasAssistantBody(continuationVariant)
        && (continuationVariant.status === 'complete' || isRetainedPartial(continuationVariant)
          || visibleMessages[index + 4]?.kind === 'runtime-control'
            && visibleMessages[index + 4]?.runtimeAction === 'continue_incomplete')) {
        // Persisted history remains branch-safe while the partial and its successful
        // (or explicitly continued) response become one legal model turn.
        const status = continuationVariant.status === 'complete' || !isRetainedPartial(continuationVariant)
          ? 'complete' : continuationVariant.status;
        result.push(contextUser(user), {
          id: continuationVariant.id, role: 'assistant', status,
          content: activeVariant.content + '\n\n' + continuationVariant.content,
        });
        index += 3;
      } else if (control.runtimeAction === 'start_writing' && control.id === userId) {
        // A failed or stopped setup reply must not strand the user's latest premise.
        result.push(contextUser(user));
        index++;
      } else if (control.runtimeAction === 'start_writing' && continuation?.role === 'assistant'
        && continuationVariant?.status === 'complete' && hasAssistantBody(continuationVariant)) {
        // The discarded setup partial remains excluded; its completed start_writing
        // reply is paired with the retained premise for all later requests.
        result.push(contextUser(user), contextAssistant(continuationVariant, 'complete'));
        index += 3;
      }
    }
  }
  let limited = result;
  if (contextLimit !== 'all') {
    const limit = Number(contextLimit);
    if ([10, 20, 50].includes(limit) && result.length > limit) {
      limited = result.slice(-limit);
      if (limited[0]?.role === 'assistant') limited = limited.slice(1);
    }
  }
  return limited.map(({ id, role, content, status, attachments }) => ({ id, role, content, status, ...(attachments ? { attachments } : {}) }));
}
