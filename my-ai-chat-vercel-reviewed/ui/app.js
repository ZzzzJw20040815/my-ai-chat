import { DEFAULT_MODEL, modelDisplayName } from '../shared/models.js';
import { API_CHANNELS, MAX_OUTPUT_TOKENS_LIMIT, MAX_SYSTEM_INSTRUCTION_LENGTH, SAFETY_CATEGORIES, SAFETY_LEVELS, THINKING_LEVEL_LABELS } from '../shared/settings.js';
import { demoData } from './demo.js';
import { icons } from './icons.js';
import {
  activeAssistantVariant,
  addAssistantVariant,
  assistantVariantById,
  createChat,
  createMessage,
  contextFor,
  ensureBranchLineage,
  formatLocalChatTitle,
  assistantVariants,
  chatAssetIds,
  lastRequestWasImage,
  latestVisibleImage,
  selectUserChild,
  uniqueId,
  userSiblingTurns,
  visibleAssistantTurn,
  visibleConversationPath,
} from './state.js';
import {
  CANONICAL_DEMO_ID,
  deleteChat,
  deleteStyleReference,
  deleteWallpaperAsset,
  loadOrSeedChats,
  loadStoryMemories,
  loadStyleReferences,
  loadWallpaperAsset,
  saveChat,
  saveStyleReference,
  saveWallpaperAsset,
  replaceStoryMemorySnapshot,
} from './storage.js';
import { renderMarkdown } from './markdown.js';
import { mountSearchSuggestion, storedWebSearchFields, webSearchMarkup } from '../shared/web-search.js';
import { IMAGE_MODEL_NAME, MAX_IMAGE_PROMPT_CHARS } from '../shared/image.js';
import { isPicture, MAX_ATTACHMENTS, PDF_TYPE } from '../shared/attachments.js';
import {
  closeAsset, closeChatAssets, keepImage, mountImages, openAsset, requestImage, saveImageToDevice, sourceForEdit, storeAssets,
} from './images.js';
import { AttachmentError, fileSize, fitsOneMessage, packChatRequest, readAttachment, stageAttachment } from './attachments.js';
import { createCreditMeter } from './credits.js';
import { consumeStream } from './stream.js';
import { createStreamRenderer, patchHtml } from './stream-render.js';
import { chatMatches, groupedHistory, historyGroup, titleFromMessage } from './history.js';
import { loadGlobalSettings, requestSettings, resetGlobalSettings, saveGlobalSettings, thinkingLevelForModel } from './settings.js';
import { applyMobileDisplayPreferences } from './mobile-display.js';
import { SettingsCodeError, createSettingsCode, parseSettingsCode } from './settings-code.js';
import { createWallpaperPresenter, decodeWallpaperImage, validateWallpaperFile } from './wallpaper.js';
import {
  MAX_BACKUP_BYTES, collectBackupImages, createBackup, downloadBackup, importBackup as mergeBackup, parseBackupText,
} from './backup.js';
import { requestStoragePersistence, storagePersistenceStatus } from './storage-persistence.js';
import { availableDefaultModel, createModelCatalog } from './model-catalog.js';
import {
  applicableStoryMemory,
  currentStoryAnchor,
  classifyStoryMemoryUpdateError,
  memoryStatusText,
  runStoryMemoryUpdate,
  storyMemoryErrorMessage,
  storyMemoryConversation,
} from './story-memory.js';
import { storyPanelView } from './story-panel.js';
import { hasMeaningfulStoryMemory } from '../shared/story-memory.js';
import { clearMobileSheetPosition, positionMobileSheet } from './mobile-sheet.js';
import { REGENERATION_REASON_OPTIONS, styleReferenceRequestItems } from '../shared/response-quality.js';
import { isManualContinuationPrompt, systemInstructionWithContinuationAnchor } from '../shared/story-runtime.js';
import {
  continuationAvailability, createRuntimeControl, isRuntimeControlMessage, isVisibleRuntimeControlMessage,
  regenerationRuntimeAction, runtimeControlLabel, setStoryRuntimeMode, setStoryRuntimeStability,
  STORY_STABILITY_OPTIONS, storyRuntimeStability, storyRuntimeState,
} from './story-runtime.js';
import {
  scrollConversationToBottom, scrollToBottomVisible, shouldFollowStreaming,
} from './scroll-position.js';

const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];
const escapeHtml = value => String(value).replace(/[&<>'"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[c]));
const STREAM_SAVE_INTERVAL_MS = 2000;
const STARTER_PROMPTS = Object.freeze([
  { label: 'Explain a concept', prompt: 'Explain this in plain terms, with one concrete example: ' },
  { label: 'Review my code', prompt: 'Review this code for bugs, edge cases and readability:\n\n' },
  { label: 'Improve my writing', prompt: 'Make this clearer and tighter without changing my voice:\n\n' },
  { label: 'Compare options', prompt: 'Compare these options and recommend one, with the trade-offs: ' },
]);
const ACTIVE_CHAT_STORAGE_KEY = 'my-ai-chat-active-chat-id';
const chats = new Map();
function createDemoChats() {
  const seedTime = Date.now();
  return Object.entries(demoData).map(([oldId, data], index) => {
    const chat = createChat();
    chat.id = oldId === 'welcome' ? CANONICAL_DEMO_ID : 'demo-' + oldId;
    chat.createdAt = new Date(seedTime + index).toISOString();
    chat.updatedAt = chat.createdAt;
    chat.title = data.title; chat.demo = true; chat.titleInitialized = true;
    chat.messages = data.messages.map(item => createMessage(item.role, item.text, DEFAULT_MODEL));
    return chat;
  });
}
let renamingChatId = null;
let activeChat, generation = null, editingId = null, editDraft = null, toastTimer, storageWarningShown = false;
let wallpaperRecord = null, wallpaperBusy = false;
let dataTransferBusy = false, persistenceRequestBusy = false;
let modelCatalogBusy = false;
let storyMemoryBusy = false, storyMemoryLoaded = false, storyMemorySnapshots = [], storyMemoryProgress = null;
const storyMemoryFailures = new Map();
let styleReferences = [];
let persistenceStatus = { state: 'checking', supported: true };
let activeSurfaceMenu = null;
let scrollBottomVisible = false;
const modelCatalog = createModelCatalog();
let globalSettings = loadGlobalSettings();
if (globalSettings.apiChannel === 'vertex') modelCatalog.setChannel('vertex');
applyMobileDisplayPreferences(globalSettings);
function ensureAvailableDefaultModel(confirmed = !!modelCatalog.syncedAt) {
  const available = availableDefaultModel(globalSettings.defaultModel, modelCatalog);
  if (confirmed && available !== globalSettings.defaultModel) {
    globalSettings = saveGlobalSettings({ ...globalSettings, defaultModel: available });
  }
}
ensureAvailableDefaultModel(false);
const modelName = id => modelCatalog.metadata(id)?.name || modelDisplayName(id);
const conversation = $('#conversation'), input = $('#messageInput');
const wallpaperPresenter = createWallpaperPresenter({ conversation, preview: $('#wallpaperPreview') });
const sendIcon = $('#sendButton').innerHTML;
const mobile = matchMedia('(max-width: 819px)');
const touchKeyboard = matchMedia('(hover: none) and (pointer: coarse)');
let storyPanelExpanded = !mobile.matches;
const current = () => chats.get(activeChat);

function toast(message) {
  const element = $('#toast');
  element.textContent = message; element.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => element.classList.remove('show'), 2500);
}
function rememberActiveChat(id) {
  try { localStorage.setItem(ACTIVE_CHAT_STORAGE_KEY, id); } catch {}
}
async function persistChat(chat) {
  chat.updatedAt = new Date().toISOString();
  try { await saveChat(chat); }
  catch {
    if (!storageWarningShown) {
      storageWarningShown = true;
      toast('Local storage is unavailable. This session will remain in memory only.');
    }
  }
}
function renderHistory() {
  const term = $('#chatSearch').value.trim().toLowerCase(), list = $('.history-scroll');
  const groups = groupedHistory([...chats.values()].filter(chat => chatMatches(chat, term)));
  list.replaceChildren(...groups.map(([label, items]) => {
    const section = document.createElement('section'); section.className = 'history-section';
    section.innerHTML = '<div class="section-label">' + label + '</div>';
    section.append(...items.map(historyRow));
    return section;
  }));
  if (!groups.length) {
    const empty = document.createElement('p'); empty.className = 'search-empty'; empty.textContent = 'No chats found';
    list.append(empty);
  }
}
function historyRow(chat) {
  const row = document.createElement('div'), active = chat.id === activeChat;
  row.className = 'history-row' + (active ? ' active' : '');
  if (renamingChatId === chat.id) {
    const field = document.createElement('input');
    field.className = 'rename-input'; field.value = chat.title; field.maxLength = 120; field.setAttribute('aria-label', 'Chat title');
    const finish = save => {
      if (renamingChatId !== chat.id) return;
      renamingChatId = null;
      const title = field.value.trim();
      if (save && title && title !== chat.title) {
        chat.title = title; chat.titleInitialized = true; void persistChat(chat);
        if (chat.id === activeChat) renderConversation();
      }
      renderHistory();
    };
    field.addEventListener('blur', () => finish(true));
    field.addEventListener('keydown', event => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Enter') { event.preventDefault(); finish(true); }
      if (event.key === 'Escape') { event.stopPropagation(); finish(false); }
    });
    row.append(field);
    return row;
  }
  const button = document.createElement('button');
  button.className = 'history-item chat-item' + (active ? ' active' : '');
  button.dataset.chatId = chat.id; button.setAttribute('aria-current', String(active));
  button.innerHTML = '<span class="chat-title">' + escapeHtml(chat.title) + '</span>';
  button.addEventListener('click', () => selectChat(chat.id));
  const more = document.createElement('button');
  more.className = 'chat-more'; more.type = 'button'; more.innerHTML = icons.more;
  more.setAttribute('aria-label', 'Options for ' + chat.title); more.setAttribute('aria-haspopup', 'menu');
  more.addEventListener('click', () => openChatMenu(chat.id, more));
  row.append(button, more);
  return row;
}
function closeChatMenu() { hideSurfaceMenu($('#chatMenu')); }
function openChatMenu(chatId, anchor) {
  const menu = $('#chatMenu');
  menu.dataset.chatId = chatId;
  menu.innerHTML = '<button type="button" role="menuitem" data-chat-command="rename">Rename</button>' +
    '<button type="button" role="menuitem" class="danger-text" data-chat-command="delete"' +
    (generation?.chatId === chatId || storyMemoryBusy ? ' disabled' : '') + '>Delete</button>';
  showSurfaceMenu(menu);
  if (mobile.matches) return;
  const rect = anchor.getBoundingClientRect(), height = menu.getBoundingClientRect().height;
  menu.style.left = rect.left + 'px';
  menu.style.top = Math.min(rect.bottom + 4, window.innerHeight - height - 10) + 'px';
  $('button', menu).focus();
}
function renameChat(chatId) {
  renamingChatId = chatId; renderHistory();
  const field = $('.rename-input'); field?.focus(); field?.select();
}
async function removeChat(chatId) {
  const chat = chats.get(chatId);
  if (!chat || generation?.chatId === chatId || storyMemoryBusy) return;
  if (!window.confirm('Delete “' + chat.title + '”?\n\nThis removes the chat and its Story Memory from this device. It cannot be undone.')) return;
  try { await deleteChat(chatId); }
  catch { toast('This chat could not be deleted. Please try again.'); return; }
  storyMemorySnapshots = storyMemorySnapshots.filter(snapshot => snapshot.chatId !== chatId);
  storyMemoryFailures.delete(chatId); closeChatAssets(chatId);
  if (chatId === activeChat) {
    const next = groupedHistory([...chats.values()].filter(item => item.id !== chatId))[0]?.[1][0];
    if (next) selectChat(next.id); else await newChat();
  }
  chats.delete(chatId); renderHistory(); toast('Chat deleted');
}
function action(action, label, icon, selected = false, disabled = false) {
  return '<button class="action-button' + (selected ? ' active' : '') + '" data-action="' + action + '" aria-label="' + label + '" title="' + label + '"' +
    (['like', 'dislike'].includes(action) ? ' aria-pressed="' + selected + '"' : '') + (disabled ? ' disabled' : '') +
    '>' + icon + '<span class="action-label">' + label + '</span></button>';
}
function fileLabel(attachment) {
  const extension = /\.([a-z0-9]{1,5})$/i.exec(attachment.name)?.[1]?.toUpperCase();
  const kind = attachment.type === PDF_TYPE ? 'PDF' : extension || '文件';
  return kind + (attachment.extracted ? ' · 只读取文字' : ' · ' + fileSize(attachment.size));
}
function fileChip(attachment) {
  return '<span class="file-chip">' + icons.file + '<span><strong>' + escapeHtml(attachment.name) + '</strong><small>' +
    escapeHtml(fileLabel(attachment)) + '</small></span></span>';
}
function attachmentsHtml(message) {
  if (!message.attachments?.length) return '';
  const pictures = message.attachments.filter(isPicture), files = message.attachments.filter(item => !isPicture(item));
  const ratio = pictures[0]?.width ? pictures[0].width / pictures[0].height : 1;
  return '<div class="sent-files">' + (pictures.length ? '<div class="sent-pictures' + (pictures.length === 1 ? ' single" style="--image-ratio:' + ratio.toFixed(4) : '') + '">' +
    pictures.map(item => '<span><img data-image-id="' + escapeHtml(item.id) + '" alt="' + escapeHtml(item.name) + '" /></span>').join('') + '</div>' : '') +
    files.map(fileChip).join('') + '</div>';
}
function messageHtml(message) {
  const busy = !!generation;
  if (message.role === 'user') {
    const runtimeLabel = runtimeControlLabel(message);
    if (runtimeLabel) return '<div class="message-bubble runtime-control-bubble"><small>故事操作</small><p>' +
      escapeHtml(runtimeLabel) + '</p></div>';
    const draftContent = editDraft?.chatId === activeChat && editDraft.messageId === message.id
      ? editDraft.draftContent : message.content;
    if (editingId === message.id) return '<div class="edit-area">' + attachmentsHtml(message) + '<textarea aria-label="Edit message" maxlength="50000">' + escapeHtml(draftContent) +
      '</textarea><p class="edit-note">保存后会创建新的用户分支，原消息和后续回复都会保留。</p><div class="edit-controls"><button class="small-button" data-action="edit-cancel">取消</button><button class="small-button primary" data-action="edit-save">保存并重新生成</button></div></div>';
    const siblings = userSiblingTurns(current(), message);
    const siblingIndex = Math.max(0, siblings.findIndex(item => item.id === message.id));
    const navigationBusy = busy || !!editingId || storyMemoryBusy;
    const userVariantNav = siblings.length > 1 ? '<span class="variant-nav" aria-label="用户消息分支"><button data-action="user-variant-prev" aria-label="上一个用户消息分支" title="上一个用户消息分支"' +
      (navigationBusy || siblingIndex === 0 ? ' disabled' : '') + '>‹</button><span>' + (siblingIndex + 1) + ' / ' + siblings.length + '</span><button data-action="user-variant-next" aria-label="下一个用户消息分支" title="下一个用户消息分支"' +
      (navigationBusy || siblingIndex === siblings.length - 1 ? ' disabled' : '') + '>›</button></span>' : '';
    const imageLabel = message.imageRequest
      ? '<small class="image-request-label">' + (message.imageRequest.baseId ? '修改图片' : '画新图') + '</small>' : '';
    return '<div class="message-bubble">' + imageLabel + attachmentsHtml(message) + (message.content ? '<p>' + escapeHtml(message.content) + '</p>' : '') +
      '</div><div class="message-actions">' + action('edit', 'Edit', icons.edit, false, busy || storyMemoryBusy) +
      action('copy', 'Copy', icons.copy, false, !message.content) + userVariantNav + '</div>';
  }
  const variant = activeAssistantVariant(message);
  const variants = Array.isArray(message.variants) && message.variants.length ? message.variants : [message];
  const variantIndex = Math.max(0, variants.findIndex(item => item.id === variant.id));
  const generating = ['sending','generating'].includes(variant.status);
  const request = current().messages.find(item => item.id === message.parentUserId);
  const styleSaved = styleReferences.some(reference => reference.sourceVariantId === variant.id);
  const status = generating ? '<span class="generation-status">' + (variant.status === 'sending' ? 'Sending…' : 'Generating…') + '</span>' :
    variant.status === 'stopped' ? '<span class="generation-status">Stopped · partial response excluded from context</span>' : '';
  const error = variant.error ? '<div class="error-note" role="alert">' + escapeHtml(variant.error) + '</div>' : '';
  const variantNav = variants.length > 1 ? '<span class="variant-nav" aria-label="Response variants"><button data-action="variant-prev" aria-label="Previous response" title="Previous response"' +
    (busy || variantIndex === 0 ? ' disabled' : '') + '>‹</button><span>' + (variantIndex + 1) + ' / ' + variants.length + '</span><button data-action="variant-next" aria-label="Next response" title="Next response"' +
    (busy || variantIndex === variants.length - 1 ? ' disabled' : '') + '>›</button></span>' : '';
  if (request?.imageRequest) return imageReplyHtml(variant, request, { busy, generating, error, variantNav });
  const lastAssistant = visibleConversationPath(current()).filter(item => item.role === 'assistant').at(-1);
  const showContinue = message.id === lastAssistant?.id && continuationAvailability(current(), busy).action === 'continue_incomplete';
  return '<div class="assistant-mark" aria-hidden="true">AI</div><div class="assistant-body"><div class="message-content">' +
    (variant.content ? renderMarkdown(variant.content) : generating ? '<div class="typing" aria-label="Generating"><i></i><i></i><i></i></div>' : '') +
    '</div>' + webSearchMarkup(variant, escapeHtml) + status + error + (variant.notice ? '<p class="generation-status">' + escapeHtml(variant.notice) + '</p>' : '') +
    '<div class="message-actions">' + action('copy', 'Copy', icons.copy, false, !variant.content) +
    (showContinue ? action('continue-incomplete', '继续未完成', icons.redo, false, busy) : '') +
    action('regenerate', variant.status === 'error' || variant.status === 'stopped' ? 'Retry' : '重新生成', icons.redo, false, busy) +
    action('save-style', styleSaved ? '已保存' : '保存风格', icons.bookmark, styleSaved, generating || !variant.content) +
    action('like', 'Like', icons.like, variant.feedback === 'like', generating) +
    action('dislike', 'Dislike', icons.dislike, variant.feedback === 'dislike', generating) + variantNav +
    '</div><span class="message-model">' + escapeHtml(modelName(variant.model)) + '</span></div>';
}
function imageReplyHtml(variant, request, { busy, generating, error, variantNav }) {
  const { image } = variant;
  const ratio = image?.width && image?.height ? image.width / image.height : 1;
  const picture = image
    ? '<div class="image-frame" style="--image-ratio:' + ratio.toFixed(4) + '"><img data-image-id="' + escapeHtml(image.id) +
      '" alt="' + escapeHtml(request.content) + '" /></div>'
    : generating ? '<div class="image-pending"><div class="typing" aria-hidden="true"><i></i><i></i><i></i></div><span>' +
      (request.imageRequest.baseId ? '正在修改图片…' : '正在画图…') + '</span></div>' : '';
  return '<div class="assistant-mark" aria-hidden="true">AI</div><div class="assistant-body image-reply"><div class="message-content">' + picture +
    '</div>' + error + (variant.status === 'stopped' ? '<span class="generation-status">已停止，没有保存图片</span>' : '') +
    '<div class="message-actions">' + (image ? action('save-image', '保存图片', icons.download) : '') +
    action('regenerate', image ? '重新画一张' : '重试', icons.redo, false, busy) +
    (image ? action('like', 'Like', icons.like, variant.feedback === 'like') +
      action('dislike', 'Dislike', icons.dislike, variant.feedback === 'dislike') : '') + variantNav +
    '</div><span class="message-model">' + IMAGE_MODEL_NAME + '</span></div>';
}
function panelList(title, items) {
  if (!items.length) return '';
  return '<section class="story-panel-section"><h3>' + escapeHtml(title) + '</h3><ul>' +
    items.map(item => '<li>' + escapeHtml(item) + '</li>').join('') + '</ul></section>';
}
function mobilePanelList(title, items) {
  if (!items.length) return '';
  return '<section class="story-panel-section"><h3>' + escapeHtml(title) + '</h3><ul>' +
    items.map(item => '<li>' + escapeHtml(item) + '</li>').join('') + '</ul></section>';
}
function storyPanelHtml(snapshot, disabled) {
  const view = storyPanelView(snapshot);
  const update = '<button class="small-button" type="button" data-update-story-memory' + (disabled ? ' disabled' : '') + '>' +
    (storyMemoryBusy ? 'Updating…' : 'Update Memory') + '</button>';
  if (!view) return '<section class="story-memory-control story-panel empty" aria-label="Story Memory"><div><strong>Story Memory</strong>' +
    '<p>Story Memory not created yet.</p></div>' + update + '</section>';
  const summary = [view.centralCharacter, [view.location, view.time].filter(Boolean).join(' · '), view.relationshipSummary].filter(Boolean);
  const sceneFacts = [
    ...(view.location ? ['Location: ' + view.location] : []),
    ...(view.time ? ['Time: ' + view.time] : []),
    ...view.sceneState,
  ];
  const sections = [
    panelList('Central Character', view.centralCharacter ? [view.centralCharacter] : []),
    panelList('Scene', sceneFacts),
    panelList('Relationship', [view.relationshipSummary, ...view.relationshipChanges].filter(Boolean)),
    panelList('Current State', view.currentState),
    panelList('Clothing / Appearance', view.appearance),
    panelList('Important Memories', view.importantMemories),
    panelList('Unresolved Threads', view.unresolvedThreads),
    panelList('Other Characters', view.otherCharacters),
  ].filter(Boolean).join('');
  return '<section class="story-memory-control story-panel' + (storyPanelExpanded ? ' expanded' : ' collapsed') + '" aria-label="Story Memory">' +
    '<header class="story-panel-head"><div><strong>Story Memory</strong><span>' + escapeHtml(memoryStatusText(snapshot)) + '</span></div>' +
    '<div class="story-panel-actions">' + update + '<button class="story-panel-toggle" type="button" data-toggle-story-panel aria-expanded="' +
    storyPanelExpanded + '" aria-label="' + (storyPanelExpanded ? 'Collapse Story Memory' : 'Expand Story Memory') + '">' +
    (storyPanelExpanded ? '⌃' : '⌄') + '</button></div></header>' +
    (summary.length ? '<div class="story-panel-summary">' + summary.map(item => '<span>' + escapeHtml(item) + '</span>').join('') + '</div>' : '') +
    (storyPanelExpanded ? '<div class="story-panel-grid">' + sections + '</div>' : '') + '</section>';
}
function continueIncompleteButton(continuation) {
  if (continuation.action !== 'continue_incomplete') return '';
  return '<button class="small-button" type="button" data-story-runtime-action="continue_incomplete"' +
    (generation ? ' disabled' : '') + '>继续未完成</button>';
}
function storyRuntimeHtml(chat) {
  const runtime = storyRuntimeState(chat);
  const continuation = continuationAvailability(chat, !!generation);
  const continueButton = continueIncompleteButton(continuation);
  if (!runtime.enabled) return '<div class="story-runtime-control"><button class="small-button" type="button" data-story-runtime-action="prepare_story"' +
    (generation ? ' disabled' : '') + '>开始构思</button>' + continueButton + '</div>';
  if (runtime.mode === 'setup') {
    const availability = startWritingAvailability(chat);
    return '<div class="story-runtime-control"><span class="story-runtime-status"><i></i>构思中</span>' +
    continueButton +
    '<button class="small-button primary" type="button" data-story-runtime-action="start_writing"' +
    (availability.enabled ? '' : ' disabled title="' + escapeHtml(availability.reason) + '"') + '>开始正文</button>' +
    '<button class="small-button" type="button" data-story-runtime-action="exit_story">退出故事模式</button></div>';
  }
  return '<div class="story-runtime-control"><span class="story-runtime-status"><i></i>正文中</span>' +
    continueButton +
    '<button class="small-button" type="button" data-open-runtime-menu' + (continuation.action ? '' : ' disabled') + ' aria-haspopup="menu" aria-expanded="false">故事操作</button></div>';
}
function starterHtml() {
  return '<div class="starters">' + STARTER_PROMPTS.map((item, index) =>
    '<button type="button" data-starter="' + index + '">' + escapeHtml(item.label) + '</button>').join('') + '</div>';
}
function renderConversation(bottom = false) {
  const chat = current(), saved = conversation.scrollTop;
  const memory = applicableStoryMemory(chat, storyMemorySnapshots);
  const memoryDisabled = storyMemoryBusy || !!generation || !currentStoryAnchor(chat);
  conversation.innerHTML = '<div class="conversation-inner"><div class="chat-heading"><p class="eyebrow">' +
    escapeHtml((chat.demo ? 'Demo conversation' : historyGroup(chat.updatedAt)) + ' · ' + modelName(chat.model)) +
    '</p><h1>' + escapeHtml(chat.messages.length ? chat.title : 'What would you like to explore?') +
    '</h1>' + storyRuntimeHtml(chat) + storyPanelHtml(memory, memoryDisabled) + '</div><div class="messages"></div>' +
    (chat.messages.length ? '' : starterHtml()) + '</div>';
  for (const message of visibleConversationPath(chat).filter(message => !isRuntimeControlMessage(message) || isVisibleRuntimeControlMessage(message))) {
    const article = document.createElement('article'); article.className = 'message ' + message.role;
    article.dataset.messageId = message.id; article.innerHTML = messageHtml(message);
    mountSearchSuggestions(article); mountImages(article);
    $('.messages').append(article);
  }
  syncImageMode();
  syncMobileStoryButton(chat);
  resizeEditTextarea($('.edit-area textarea'));
  if (!$('#storyMenu').hidden) renderStoryMenu($('#storyMenu').dataset.view || 'overview');
  conversation.scrollTop = bottom ? conversation.scrollHeight : saved;
  syncScrollToBottomButton();
}

function syncScrollToBottomButton() {
  const button = $('#scrollToBottom');
  scrollBottomVisible = scrollToBottomVisible(conversation, scrollBottomVisible);
  button.hidden = !scrollBottomVisible;
}

function syncMobileStoryButton(chat = current()) {
  const runtime = storyRuntimeState(chat);
  const label = runtime.mode === 'setup' ? '故事 · 构思中' : runtime.mode === 'writing' ? '故事 · 正文中' : '故事';
  $('#mobileStoryLabel').textContent = label;
  $('#mobileStoryButton').setAttribute('aria-label', label);
}

function resizeEditTextarea(textarea) {
  if (!textarea?.matches('.edit-area textarea')) return;
  const minimum = mobile.matches ? 176 : 90;
  const viewportHeight = window.visualViewport?.height || window.innerHeight;
  const maximum = mobile.matches ? Math.max(minimum, Math.min(380, Math.floor(viewportHeight * .46))) : 420;
  textarea.style.height = 'auto';
  const contentHeight = Math.max(minimum, textarea.scrollHeight || 0);
  textarea.style.height = Math.min(contentHeight, maximum) + 'px';
  textarea.style.overflowY = contentHeight > maximum ? 'auto' : 'hidden';
}

function keepEditControlsVisible() {
  if (!mobile.matches || !editingId) return;
  const area = $('.edit-area');
  if (!area) return;
  resizeEditTextarea($('textarea', area));
  const viewport = window.visualViewport;
  const controls = $('.edit-controls', area);
  if (!viewport || !controls?.getBoundingClientRect) return;
  const rect = controls.getBoundingClientRect();
  const top = viewport.offsetTop || 0, bottom = top + viewport.height - 12;
  if (rect.bottom > bottom || rect.top < top) area.scrollIntoView?.({ block: 'end', behavior: 'auto' });
}

function beginHistoricalEdit(chat, message) {
  editingId = message.id;
  editDraft = { chatId: chat.id, messageId: message.id, draftContent: message.content };
}

function clearHistoricalEdit() {
  editingId = null;
  editDraft = null;
}

async function updateStoryMemory() {
  const chat = current();
  if (storyMemoryBusy || generation || editingId || !chat) return;
  if (!channelReady()) return;
  let stage = 'planning';
  storyMemoryBusy = true; renderConversation();
  if (!$('#storyMenu').hidden) renderStoryMenu($('#storyMenu').dataset.view || 'overview');
  try {
    stage = 'extraction';
    const result = await runStoryMemoryUpdate({
      chat, snapshots: storyMemorySnapshots, fetchImpl: fetch,
      safetySettings: requestSettings(globalSettings, modelCatalog.metadata(chat.model) || {
        source: 'discovered', capabilities: { thinkingLevels: [], samplingOverrides: false, safetySettings: false },
      }).safetySettings,
      apiChannel: globalSettings.apiChannel,
      save: snapshot => replaceStoryMemorySnapshot(snapshot),
      onProgress: progress => {
        storyMemoryProgress = progress;
        if (current()?.id === chat.id) renderConversation();
        if (!$('#storyMenu').hidden) renderStoryMenu($('#storyMenu').dataset.view || 'overview');
      },
    });
    if (result.updated) storyMemorySnapshots = result.snapshots;
    storyMemoryFailures.delete(chat.id);
    toast(result.updated ? '故事记忆已更新' : '故事记忆已经是最新状态。');
  } catch (error) {
    const code = classifyStoryMemoryUpdateError(error, stage);
    storyMemoryFailures.set(chat.id, { code, message: storyMemoryErrorMessage(code) });
    console.error('[StoryMemoryUpdate]', {
      code, stage, serverCode: error?.details?.serverCode || null,
      status: error?.details?.status || null, reason: error?.details?.reason || null,
      chunkIndex: storyMemoryProgress?.index || null, chunkTotal: storyMemoryProgress?.total || null,
    });
    toast(storyMemoryErrorMessage(code) + ' 错误代码：' + code);
  } finally {
    storyMemoryBusy = false; storyMemoryProgress = null;
    if (current()?.id === chat.id) renderConversation();
    if (!$('#storyMenu').hidden) renderStoryMenu($('#storyMenu').dataset.view || 'overview');
  }
}
function mountSearchSuggestions(root) {
  if (!root?.querySelectorAll) return;
  for (const host of root.querySelectorAll('.search-suggestion-host')) mountSearchSuggestion(host, window);
}
function updateMessage(chatId, message) {
  if (activeChat !== chatId) return;
  const nearBottom = shouldFollowStreaming(conversation);
  const element = $('[data-message-id="' + message.id + '"]');
  streamRenderer.cancel();
  if (element) {
    element.innerHTML = messageHtml(message);
    mountSearchSuggestions(element); mountImages(element);
  }
  if (nearBottom) conversation.scrollTop = conversation.scrollHeight;
  syncScrollToBottomButton();
}
// While a reply streams, only its text changes. Leaving the rest of the message alone keeps its buttons clickable.
const streamRenderer = createStreamRenderer((chatId, message) => {
  if (activeChat !== chatId) return;
  const content = $('[data-message-id="' + message.id + '"] .message-content');
  if (!content) return;
  const follow = shouldFollowStreaming(conversation);
  patchHtml(content, renderMarkdown(activeAssistantVariant(message).content));
  if (follow) conversation.scrollTop = conversation.scrollHeight;
  syncScrollToBottomButton();
});
function syncComposer() {
  const active = generation?.chatId === activeChat;
  $('#sendButton').type = active ? 'button' : 'submit';
  $('#sendButton').setAttribute('aria-label', active ? 'Stop generation' : 'Send message');
  $('#sendButton').title = active ? 'Stop generation' : 'Send message';
  $('#sendButton').innerHTML = active ? '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="7" width="10" height="10" fill="currentColor" stroke="none"/></svg>' : sendIcon;
  const files = pendingFiles(current());
  $('#sendButton').disabled = !active && (!!generation || !!editingId || files.some(item => item.busy) || !input.value.trim() && !files.length);
  $('#modelButton').disabled = !!generation;
  input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 160) + 'px';
}
function syncModel() {
  const id = current().model;
  $('#currentModel').textContent = modelName(id); syncImageMode();
  $('#modelMenu').innerHTML = modelCatalog.models.map(model => '<button class="model-option' + (id === model.id ? ' selected' : '') +
    '" role="option" aria-selected="' + (id === model.id) + '" data-model="' + model.id + '"><span><strong>' +
    escapeHtml(model.name) + (model.source === 'discovered' ? ' <span class="model-source-badge">Auto</span>' : '') +
    '</strong><small>' + escapeHtml(model.description) + '</small></span><span>' + (id === model.id ? '✓' : '') + '</span></button>').join('');
}
// Picture mode follows the conversation: it stays on while the newest request is a picture,
// so "remove the horns" edits it. The button overrides that for the next message only.
// A file added to the message is there to be read, so it also brings the chat back to text. With the button
// on, a single added picture is the one to edit.
const pendingFiles = chat => chat.pendingFiles || [];
const imageModeOn = chat => chat.imageMode ?? (pendingFiles(chat).length ? false : lastRequestWasImage(chat));
const pendingPicture = chat => pendingFiles(chat).length === 1 && isPicture(chat.pendingFiles[0].attachment) ? chat.pendingFiles[0].attachment : null;
const imageToEdit = chat => pendingFiles(chat).length ? pendingPicture(chat) : chat.imageFresh ? null : latestVisibleImage(chat);
function renderPendingFiles() {
  const files = pendingFiles(current()), errors = current().fileErrors || [], strip = $('#pendingFiles');
  strip.hidden = !files.length && !errors.length;
  strip.innerHTML = (files.length ? '<ul>' + files.map(item => '<li data-pending-file="' + item.key + '"' + (item.busy ? ' class="busy" aria-busy="true"' : '') + '>' +
    (item.busy ? '<span class="file-chip">' + icons.file + '<span><strong>' + escapeHtml(item.name) + '</strong><small>正在读取…</small></span></span>'
      : isPicture(item.attachment) ? '<img data-image-id="' + escapeHtml(item.attachment.id) + '" alt="' + escapeHtml(item.name) + '" />' : fileChip(item.attachment)) +
    '<button type="button" data-remove-file aria-label="移除 ' + escapeHtml(item.name) + '">×</button></li>').join('') + '</ul>' : '') +
    errors.map(error => '<p role="alert">' + escapeHtml(error) + '</p>').join('');
  mountImages(strip);
}
function syncPendingFiles() { renderPendingFiles(); syncImageMode(); syncComposer(); }
async function addFiles(list) {
  const chat = current(), files = [...list];
  if (!files.length) return;
  chat.pendingFiles ||= []; chat.fileErrors = [];
  const room = Math.max(0, MAX_ATTACHMENTS - chat.pendingFiles.length);
  if (files.length > room) chat.fileErrors.push(`一条消息最多附 ${MAX_ATTACHMENTS} 个文件，有 ${files.length - room} 个没有加入。`);
  const added = files.slice(0, room).map(file => ({ key: uniqueId(), name: file.name || '附件', file, busy: true }));
  chat.pendingFiles.push(...added);
  const refresh = () => { if (current() === chat) syncPendingFiles(); };
  refresh();
  // One at a time: a phone can run out of memory with several large photos open.
  for (const item of added) {
    let problem = null;
    try {
      const read = await readAttachment(item.file);
      if (!chat.pendingFiles.includes(item)) continue;
      const { record, attachment } = stageAttachment(chat.id, read);
      const ready = chat.pendingFiles.filter(other => other.attachment).map(other => other.attachment);
      if (fitsOneMessage([...ready, attachment])) Object.assign(item, { record, attachment, busy: false });
      else { closeAsset(record.id); problem = `加上它就超过一次 4 MB 的上限了：${attachment.name}`; }
    } catch (error) { problem = error instanceof AttachmentError ? error.message : `无法读取这个文件：${item.name}`; }
    item.file = null;
    if (problem) {
      chat.pendingFiles = chat.pendingFiles.filter(other => other !== item); chat.fileErrors.push(problem);
    }
    refresh();
  }
}
function removePendingFile(key) {
  const chat = current(), item = pendingFiles(chat).find(file => file.key === key);
  if (!item) return;
  chat.pendingFiles = chat.pendingFiles.filter(file => file !== item); chat.fileErrors = [];
  if (item.record) closeAsset(item.record.id);
  syncPendingFiles();
}
function syncImageMode() {
  const chat = current(), on = imageModeOn(chat), base = on ? imageToEdit(chat) : null;
  const latest = on && !pendingFiles(chat).length ? latestVisibleImage(chat) : null;
  const button = $('#imageMode');
  button.setAttribute('aria-pressed', String(on)); button.disabled = !!generation;
  button.title = on ? '关闭画图，回到文字聊天' : '画图'; button.setAttribute('aria-label', button.title);
  $('.thinking-control').hidden = on;
  input.placeholder = on ? (base ? '描述怎么改这张图片…' : '描述想要的图片…') : 'Message ' + modelName(chat.model) + '…';
  $('#imageBase').hidden = !latest;
  if (!latest) return;
  $('#imageBaseLabel').textContent = base ? '在这张图片上修改' : '画一张新图片';
  $('#imageBaseToggle').textContent = base ? '改为画新图' : '改为修改上一张';
  const thumb = $('#imageBaseThumb');
  thumb.hidden = !base;
  if (base && thumb.dataset.imageId !== base.id) { thumb.removeAttribute('src'); thumb.dataset.imageId = base.id; }
  if (base) void openAsset(base.id).then(entry => { if (entry && thumb.dataset.imageId === base.id) thumb.src = entry.url; });
}
function setModelMenu(open, focus = false) {
  $('#modelMenu').classList.toggle('open', open); $('#modelButton').setAttribute('aria-expanded', String(open));
  if (open && focus) $('.model-option.selected')?.focus();
}
function closeSidebar(restore = false) {
  $('#sidebar').classList.remove('open'); $('#mobileScrim').classList.remove('show');
  $('#openSidebar').setAttribute('aria-expanded', 'false');
  $('.main-panel').inert = false; $('#sidebar').inert = mobile.matches;
  if (restore && mobile.matches) $('#openSidebar').focus();
}
function openSidebar() {
  $('#sidebar').inert = false; $('#sidebar').classList.add('open'); $('#mobileScrim').classList.add('show');
  $('#openSidebar').setAttribute('aria-expanded', 'true'); $('.main-panel').inert = true; $('#closeSidebar').focus();
}
function selectChat(id) {
  current().draft = input.value; current().scrollTop = conversation.scrollTop;
  activeChat = id; clearHistoricalEdit(); input.value = current().draft;
  closeRegenerateMenu(); closeRuntimeMenu(); closeStoryMenu();
  rememberActiveChat(activeChat);
  closeSidebar(); syncModel(); syncPendingFiles(); renderHistory(); renderConversation();
  conversation.scrollTop = current().scrollTop ?? conversation.scrollHeight;
}
async function newChat() {
  const chat = createChat(availableDefaultModel(globalSettings.defaultModel, modelCatalog)); chats.set(chat.id, chat); $('#chatSearch').value = '';
  selectChat(chat.id); input.focus(); await persistChat(chat);
}
function syncSettingsUi() {
  const settingsModelId = availableDefaultModel(globalSettings.defaultModel, modelCatalog);
  const currentModel = modelCatalog.metadata(current()?.model) || null;
  const capabilities = currentModel?.capabilities;
  $('#defaultModelSetting').innerHTML = modelCatalog.models.map(model => '<option value="' + model.id + '">' + escapeHtml(model.name) +
    (model.source === 'discovered' ? ' · Auto' : '') + '</option>').join('');
  $('#defaultModelSetting').value = settingsModelId;
  $('#currentChatModelSetting').textContent = currentModel?.name || modelName(current()?.model);
  $('#refreshModels').disabled = modelCatalogBusy;
  $('#refreshModels').textContent = modelCatalogBusy ? 'Refreshing…' : 'Refresh Models';
  $('#modelCatalogSynced').textContent = modelCatalog.syncedAt
    ? 'Last synced: ' + new Date(modelCatalog.syncedAt).toLocaleString() : 'Last synced: Never';
  $('#systemInstructionSetting').value = globalSettings.systemInstruction;
  $('#systemInstructionCount').textContent = globalSettings.systemInstruction.length + ' / ' + MAX_SYSTEM_INSTRUCTION_LENGTH;
  $('#contextLimitSetting').value = globalSettings.contextLimit;
  $('#webSearchSetting').checked = globalSettings.webSearch !== 'off';
  $('#maxOutputTokensSetting').value = globalSettings.maxOutputTokens ?? '';
  const outputTokenLimit = Number.isInteger(capabilities?.outputTokenLimit)
    ? Math.min(MAX_OUTPUT_TOKENS_LIMIT, capabilities.outputTokenLimit) : null;
  $('#maxOutputTokensSetting').max = String(outputTokenLimit || MAX_OUTPUT_TOKENS_LIMIT);
  $('#maxOutputTokensSupport').textContent = outputTokenLimit == null
    ? '当前模型的输出上限未知；留空将使用模型默认值。'
    : globalSettings.maxOutputTokens != null && globalSettings.maxOutputTokens > outputTokenLimit
      ? '已保存的偏好超过当前模型上限，本聊天将使用模型默认值。'
      : '当前模型上限：' + outputTokenLimit.toLocaleString() + '；留空将使用模型默认值。';
  $('#thinkingLevelSetting').value = globalSettings.thinkingLevel;
  $$('[data-mobile-density]').forEach(button => {
    const active = button.dataset.mobileDensity === globalSettings.mobileDisplay.density;
    button.classList.toggle('active', active); button.setAttribute('aria-checked', String(active));
  });
  $$('[data-chat-text-size]').forEach(button => {
    const active = button.dataset.chatTextSize === globalSettings.mobileDisplay.chatTextSize;
    button.classList.toggle('active', active); button.setAttribute('aria-checked', String(active));
  });
  const thinkingLevels = Array.isArray(capabilities?.thinkingLevels) ? capabilities.thinkingLevels : [];
  for (const option of $('#thinkingLevelSetting').options) {
    option.disabled = option.value !== 'default' && !thinkingLevels.includes(option.value);
  }
  $('#thinkingSupport').textContent = thinkingLevels.length
    ? '当前聊天模型支持：' + thinkingLevels.map(level => THINKING_LEVEL_LABELS[level] || level).join('、') + '；不支持的已保存偏好将使用模型默认值。'
    : '当前模型未提供可调 thinking level；将使用模型默认值。';
  const invalidChannel = globalSettings.apiChannelInvalid === true;
  for (const input of document.querySelectorAll('[name="apiChannelSetting"]')) {
    input.checked = !invalidChannel && input.value === globalSettings.apiChannel;
  }
  const channelToolbar = $('#apiChannelToolbar');
  if (channelToolbar) channelToolbar.value = invalidChannel ? '' : (globalSettings.apiChannel || 'ai-studio');
  const channelNote = $('#apiChannelNote');
  if (channelNote) channelNote.textContent = invalidChannel
    ? '已保存的通道值无效。请重新选择 Gemini API Key 或 Vertex AI。系统没有自动改成另一条通道。'
    : globalSettings.apiChannel === 'vertex'
      ? 'Vertex 请求使用服务器凭据，不会携带 Gemini API key。目录中的内置模型不代表当前 Google Cloud 项目或区域已经开通该模型。'
      : 'Gemini API Key 通道沿用现有的 Developer API。切换通道不会清除本地保存的 Gemini API key。';
  syncThinkingControl();
  const samplingSupported = capabilities?.samplingOverrides === true;
  // Preserve the global preference as read-only state even when this model keeps
  // sampling model-managed; requestSettings remains the capability gate.
  $('#samplingEnabledSetting').checked = globalSettings.samplingOverrides.enabled;
  $('#samplingEnabledSetting').disabled = !samplingSupported;
  $('#samplingSupport').textContent = samplingSupported
    ? '当前聊天模型允许自定义采样。'
    : '由当前聊天模型管理；已保存的旧采样值不会发送。';
  $('#temperatureSetting').value = globalSettings.samplingOverrides.temperature;
  $('#topPSetting').value = globalSettings.samplingOverrides.topP;
  $('#topKSetting').value = globalSettings.samplingOverrides.topK;
  const topKSupported = capabilities?.topK === true;
  $('#topKSetting').disabled = !globalSettings.samplingOverrides.enabled || !topKSupported;
  $('#topKField').classList.toggle('unsupported', !topKSupported);
  $('#topKSupport').textContent = topKSupported ? '' : 'Not supported by the selected model.';
  $('#advancedFields').disabled = !samplingSupported || !globalSettings.samplingOverrides.enabled;
  // A fieldset disables all descendants, then Top K adds its model capability constraint.
  if (samplingSupported && globalSettings.samplingOverrides.enabled) $('#topKSetting').disabled = !topKSupported;
  const safetySupported = capabilities?.safetySettings === true;
  $('#safetyModeSetting').disabled = !safetySupported;
  $('#safetyModeSetting').value = safetySupported ? globalSettings.safetySettings.mode : 'default';
  const customSafety = safetySupported && globalSettings.safetySettings.mode === 'custom';
  $('#safetyCustomFields').hidden = !customSafety;
  $('#safetyCustomFields').innerHTML = SAFETY_CATEGORIES.map(({ key, label }) =>
    '<div class="safety-category-row"><strong>' + escapeHtml(label) + '</strong><div class="safety-levels" role="radiogroup" aria-label="' +
    escapeHtml(label) + ' safety threshold">' + SAFETY_LEVELS.map(({ label: levelLabel, shortLabel, threshold }) =>
      '<button type="button" role="radio" aria-checked="' + (globalSettings.safetySettings[key] === threshold) + '" aria-label="' +
      escapeHtml(levelLabel) + '" title="' + escapeHtml(levelLabel) + '" class="' + (globalSettings.safetySettings[key] === threshold ? 'active' : '') +
      '" data-safety-category="' + key + '" data-safety-threshold="' + threshold + '">' + escapeHtml(shortLabel) + '</button>'
    ).join('') + '</div></div>'
  ).join('');
  const hasWallpaper = !!wallpaperRecord;
  $('#wallpaperCurrent').hidden = !hasWallpaper;
  $('#wallpaperName').textContent = wallpaperRecord?.name || '';
  $('#chooseWallpaper').textContent = hasWallpaper ? 'Change Image' : 'Choose Image';
  $('#chooseWallpaper').disabled = wallpaperBusy;
  $('#removeWallpaper').hidden = !hasWallpaper;
  $('#removeWallpaper').disabled = wallpaperBusy;
  $('#exportBackup').disabled = dataTransferBusy || !!generation;
  $('#importBackup').disabled = dataTransferBusy || !!generation;
  const persistenceMessages = {
    checking: 'Checking storage protection…',
    unsupported: 'Persistent storage is not supported by this browser.',
    'best-effort': 'Storage protection: Best effort',
    persistent: 'Storage protection: Persistent',
    denied: 'The browser did not grant persistent storage. Your chats are still saved locally and can be backed up manually.',
  };
  $('#storageProtectionStatus').textContent = persistenceMessages[persistenceStatus.state] || persistenceMessages['best-effort'];
  $('#requestStoragePersistence').hidden = !persistenceStatus.supported || persistenceStatus.state === 'persistent';
  $('#requestStoragePersistence').disabled = persistenceRequestBusy;
  $('#styleReferenceCount').textContent = '已保存 ' + styleReferences.length + ' / 5';
  $('#styleReferenceList').innerHTML = styleReferences.length ? styleReferences.map(reference => {
    const preview = reference.content.length > 180 ? reference.content.slice(0, 180).trimEnd() + '…' : reference.content;
    return '<article class="style-reference-item" data-style-reference-id="' + escapeHtml(reference.id) + '">' +
      '<p>' + escapeHtml(preview) + '</p><div><span>' + escapeHtml(modelName(reference.sourceModel)) + '</span>' +
      '<button class="text-button danger-text" type="button" data-delete-style-reference="' + escapeHtml(reference.id) + '">删除</button></div></article>';
  }).join('') : '<p class="style-reference-empty">暂未保存风格参考。</p>';
}
function updateGlobalSettings(patch) {
  globalSettings = saveGlobalSettings({ ...globalSettings, ...patch });
  applyMobileDisplayPreferences(globalSettings);
  syncSettingsUi();
}
function setTheme(theme) {
  document.documentElement.dataset.theme = theme;
  try { localStorage.setItem('my-ai-chat-theme', theme); } catch {}
  $('#themeHint').textContent = theme === 'dark' ? 'Dark' : 'Light';
  $('#quickTheme').setAttribute('aria-label', 'Switch to ' + (theme === 'dark' ? 'light' : 'dark') + ' mode');
  $('meta[name="theme-color"]').content = theme === 'dark' ? '#0f1219' : '#f7f8fb';
  $$('[data-theme-choice]').forEach(b => b.classList.toggle('active', b.dataset.themeChoice === theme));
}
async function refreshStoragePersistence() {
  persistenceStatus = await storagePersistenceStatus();
  syncSettingsUi();
}
function channelReady() {
  if (globalSettings.apiChannelInvalid || !API_CHANNELS.includes(globalSettings.apiChannel)) {
    toast('API 通道设置无效，请重新选择。未自动切换通道。');
    return false;
  }
  return true;
}
function closeThinkingMenu() {
  const menu = $('#thinkingMenu');
  if (!menu) return;
  menu.hidden = true;
  $('#thinkingMode')?.setAttribute('aria-expanded', 'false');
}
function syncThinkingControl() {
  const button = $('#thinkingMode');
  const menu = $('#thinkingMenu');
  if (!button || !menu) return;
  const model = modelCatalog.metadata(current()?.model);
  const levels = Array.isArray(model?.capabilities?.thinkingLevels) ? model.capabilities.thinkingLevels : [];
  const saved = globalSettings.thinkingLevel;
  const effective = thinkingLevelForModel(saved, model);
  const label = effective === 'default' ? '默认' : (THINKING_LEVEL_LABELS[effective] || effective);
  $('#thinkingModeLabel').textContent = levels.length ? label : '默认';
  button.disabled = levels.length === 0;
  let note = levels.length ? `思考深度：${label}` : '当前模型不能调节思考档位，将使用模型默认值。';
  if (levels.length && saved !== 'default' && effective === 'default') {
    note = `已保存偏好 ${THINKING_LEVEL_LABELS[saved] || saved} 不适用于当前模型，本次请求使用模型默认档位。`;
  }
  button.title = note;
  button.setAttribute('aria-label', note);
  menu.innerHTML = levels.map(level => level).concat(levels.length ? ['default'] : []).filter((level, index, all) => all.indexOf(level) === index)
    .sort((left, right) => (left === 'default' ? -1 : 1) - (right === 'default' ? -1 : 1))
    .map(level => {
      const text = level === 'default' ? '默认' : (THINKING_LEVEL_LABELS[level] || level);
      return '<button type="button" role="option" data-thinking-level="' + level + '" aria-selected="' + (saved === level) + '">' + escapeHtml(text) + '</button>';
    }).join('');
  if (!levels.length) closeThinkingMenu();
}
function applyApiChannel(channel) {
  if (!API_CHANNELS.includes(channel)) return;
  globalSettings = saveGlobalSettings({ ...globalSettings, apiChannel: channel, apiChannelInvalid: false });
  modelCatalog.setChannel(channel);
  syncSettingsUi();
  void modelCatalog.refresh({ force: true }).then(() => { syncModel(); syncSettingsUi(); }).catch(() => {
    toast('Could not refresh models. Existing models are still available.');
  });
}
async function generate(chat, user, existingTurn = null, existingVariant = null, regenerationReason = null, runtimeAction = null) {
  if (generation) return;
  if (user.imageRequest) return generateImage(chat, user, existingTurn, existingVariant);
  if (!channelReady()) return;
  const { assistant, variant, job } = beginReply(chat, user, existingTurn, existingVariant, chat.model);
  const runtime = storyRuntimeState(chat);
  const path = visibleConversationPath(chat);
  const userIndex = path.findIndex(message => message.id === user.id);
  const previous = userIndex > 0 ? path[userIndex - 1] : null;
  const previousVariant = previous?.role === 'assistant' ? activeAssistantVariant(previous) : null;
  let settings = requestSettings(globalSettings, modelCatalog.metadata(chat.model) || {
    source: 'discovered', capabilities: { thinkingLevels: [], samplingOverrides: false, safetySettings: false },
  });
  if (!isRuntimeControlMessage(user) && isManualContinuationPrompt(user.content)) {
    const systemInstruction = systemInstructionWithContinuationAnchor(settings.systemInstruction, user.content, previousVariant);
    if (systemInstruction !== settings.systemInstruction) settings = { ...settings, systemInstruction };
  }
  let readerResponse, lastSaved = Date.now();
  $('#replyStatus').textContent = 'Generating reply';
  try {
    const { headers, body, notice } = await packChatRequest({
      model: chat.model,
      messages: contextFor(chat, user.id, runtimeAction === 'start_writing' ? 'all' : globalSettings.contextLimit, {
        clientContinuationAnchor: runtimeAction === 'continue_incomplete' && !runtime.enabled,
      }),
      storyMemory: (() => {
        const memory = applicableStoryMemory(chat, storyMemorySnapshots)?.memory;
        return memory && hasMeaningfulStoryMemory(memory) ? memory : null;
      })(),
      styleReferences: styleReferenceRequestItems(styleReferences),
      ...(regenerationReason ? { regenerationReason } : {}),
      ...(runtime.enabled ? { storyRuntime: {
        mode: runtime.mode, stability: storyRuntimeStability(chat), ...(runtimeAction ? { action: runtimeAction } : {}),
      } } : {}),
      settings,
      apiChannel: globalSettings.apiChannel,
    });
    job.abort.signal.throwIfAborted();
    if (notice) variant.notice = notice;
    readerResponse = await fetch('/api/chat', { method: 'POST', headers, body, signal: job.abort.signal });
    if (!readerResponse.ok) {
      const payload = await readerResponse.json().catch(() => null);
      throw new Error(payload?.error?.message || '服务器请求失败，请重试。');
    }
    await consumeStream(readerResponse, event => {
      if (job.abort.signal.aborted) return;
      if (event.type === 'start') variant.status = 'generating';
      if (event.type === 'delta') {
        const first = !variant.content;
        variant.status = 'generating'; variant.content += event.text;
        // Save as we go, so a reload or crash keeps the partial reply.
        if (Date.now() - lastSaved > STREAM_SAVE_INTERVAL_MS) { lastSaved = Date.now(); void persistChat(chat); }
        if (!first) { streamRenderer.schedule(chat.id, assistant); return; }
      }
      if (event.type === 'error') { variant.status = 'error'; variant.error = event.message; }
      if (event.type === 'done') {
        variant.status = 'complete';
        variant.notice = [variant.notice, event.notice].filter(Boolean).join(' ') || null;
        variant.completionReason = event.completionReason === 'max_tokens' ? 'max_tokens' : 'complete';
        const grounding = storedWebSearchFields(event);
        if (grounding.webSources) variant.webSources = grounding.webSources;
        if (grounding.searchSuggestionHtml) variant.searchSuggestionHtml = grounding.searchSuggestionHtml;
      }
      updateMessage(chat.id, assistant);
    }, job.abort.signal);
  } catch (error) {
    if (job.abort.signal.aborted) variant.status = 'stopped';
    else { variant.status = 'error'; variant.error = error instanceof TypeError ? '网络连接失败，请检查网络后重试。' : error.message || '生成失败，请重试。'; }
  } finally { await finishReply(chat, assistant, variant, job); }
}
function beginReply(chat, user, existingTurn, existingVariant, model) {
  const assistant = existingTurn || createMessage('assistant', '', model);
  const variant = existingVariant || assistant;
  variant.status = 'sending';
  if (!existingTurn) {
    assistant.parentUserId = user.id;
    chat.messages.push(assistant);
  }
  const job = { chatId: chat.id, messageId: assistant.id, variantId: variant.id, abort: new AbortController() };
  generation = job; syncComposer(); renderConversation(true);
  return { assistant, variant, job };
}
async function finishReply(chat, assistant, variant, job) {
  if (generation === job) generation = null;
  updateMessage(chat.id, assistant);
  syncComposer(); syncImageMode();
  $('#replyStatus').textContent = variant.status === 'complete' ? 'Reply complete' : variant.status === 'stopped' ? 'Reply stopped' : 'Reply failed';
  if (activeChat === chat.id) renderConversation(shouldFollowStreaming(conversation));
  await persistChat(chat);
}
// The Gemini chat is billed by Google, so the line says what this balance is for.
const creditMeter = createCreditMeter({ show: ({ balance, updating }) => {
  $('#creditBalance').textContent = updating
    ? 'Vercel 余额 ' + (balance === null ? '' : '$' + balance + ' ') + '更新中…'
    : balance === null ? 'Vercel 余额读取失败，点按重试' : 'Vercel 余额 $' + balance + ' · 仅用于画图';
} });
async function generateImage(chat, user, existingTurn, existingVariant) {
  const { assistant, variant, job } = beginReply(chat, user, existingTurn, existingVariant, null);
  const { signal } = job.abort;
  $('#replyStatus').textContent = 'Generating image';
  // Saved first, so a reload in the middle leaves a reply that can be retried.
  void persistChat(chat);
  try {
    // The base was fixed when the message was sent, so retries and edited messages start from the same picture.
    const { baseId } = user.imageRequest;
    const base = baseId ? await openAsset(baseId) : null;
    if (baseId && !base) throw new Error('要修改的图片不在这台设备上，所以没有生成。可以改为画新图。');
    const result = await requestImage({
      prompt: user.content, source: base ? await sourceForEdit(base) : null, signal,
      onStart: () => { variant.status = 'generating'; },
    });
    signal.throwIfAborted();
    const { image, stored } = await keepImage(chat.id, result);
    variant.image = image; variant.status = 'complete';
    if (!stored) toast('这张图片没能存到这台设备，关闭页面后会消失。请先保存图片。');
  } catch (error) {
    if (signal.aborted) variant.status = 'stopped';
    else { variant.status = 'error'; variant.error = error instanceof TypeError ? '网络连接失败，请检查网络后重试。' : error.message || '生成失败，请重试。'; }
  } finally {
    void creditMeter.afterPicture(variant.status === 'complete');
    await finishReply(chat, assistant, variant, job);
  }
}
function stopGeneration() {
  if (!generation) return;
  generation.abort.abort();
  const chat = chats.get(generation.chatId);
  const message = chat.messages.find(m => m.id === generation.messageId);
  const variant = assistantVariantById(message, generation.variantId);
  if (variant) variant.status = 'stopped';
  updateMessage(chat.id, message); void persistChat(chat);
}
async function retry(messageId, regenerationReason = null) {
  if (generation) return;
  const chat = current();
  const message = visibleAssistantTurn(chat, messageId);
  if (!message) return;
  const user = chat.messages.find(item => item.id === message.parentUserId && item.role === 'user');
  if (!user) return;
  const variantMessage = createMessage('assistant', '', user.imageRequest ? null : chat.model);
  variantMessage.status = 'sending';
  const variant = addAssistantVariant(message, variantMessage);
  renderConversation(true); await persistChat(chat);
  void generate(chat, user, message, variant, regenerationReason, regenerationRuntimeAction(user));
}

function hideSurfaceMenu(menu) {
  if (!menu) return;
  menu.hidden = true;
  clearMobileSheetPosition(menu, $('#sheetScrim'));
  if (menu.id === 'storyMenu') $('#mobileStoryButton').setAttribute('aria-expanded', 'false');
  if (menu.id === 'runtimeMenu') $('[data-open-runtime-menu]')?.setAttribute('aria-expanded', 'false');
  if (activeSurfaceMenu === menu) activeSurfaceMenu = null;
  if (!activeSurfaceMenu) $('#sheetScrim').hidden = true;
}
function showSurfaceMenu(menu) {
  for (const other of $$('.surface-menu')) if (other !== menu) hideSurfaceMenu(other);
  menu.hidden = false; activeSurfaceMenu = menu;
  if (mobile.matches) {
    $('#sheetScrim').hidden = false;
    positionMobileSheet(menu, $('#sheetScrim'));
  } else $('#sheetScrim').hidden = true;
}
function repositionActiveSurfaceMenu() {
  if (mobile.matches && activeSurfaceMenu && !activeSurfaceMenu.hidden) {
    positionMobileSheet(activeSurfaceMenu, $('#sheetScrim'));
  }
}
function closeRegenerateMenu(restoreFocus = false) {
  const menu = $('#regenerateMenu'), messageId = menu.dataset.messageId;
  hideSurfaceMenu(menu); menu.removeAttribute('data-message-id');
  if (restoreFocus && messageId) $('[data-message-id="' + messageId + '"] [data-action="regenerate"]')?.focus();
}
function openRegenerateMenu(messageId, anchor) {
  const menu = $('#regenerateMenu');
  menu.innerHTML = '<strong>重新生成</strong>' + REGENERATION_REASON_OPTIONS.map(option =>
    '<button type="button" role="menuitem" data-regeneration-reason="' + option.id + '">' + escapeHtml(option.label) + '</button>'
  ).join('');
  menu.dataset.messageId = messageId; showSurfaceMenu(menu);
  if (!mobile.matches) {
    const rect = anchor.getBoundingClientRect(), width = Math.min(250, window.innerWidth - 20);
    const height = menu.getBoundingClientRect().height || 310;
    menu.style.left = Math.max(10, Math.min(rect.left, window.innerWidth - width - 10)) + 'px';
    menu.style.top = (rect.top >= height + 10 ? rect.top - height - 6 : Math.min(rect.bottom + 6, window.innerHeight - height - 10)) + 'px';
  }
  if (!mobile.matches) menu.querySelector('button')?.focus();
}
function closeRuntimeMenu(restoreFocus = false) {
  const menu = $('#runtimeMenu');
  hideSurfaceMenu(menu);
  const trigger = $('[data-open-runtime-menu]');
  trigger?.setAttribute('aria-expanded', 'false');
  if (restoreFocus) trigger?.focus();
}
function openRuntimeMenu(anchor) {
  closeRegenerateMenu();
  const menu = $('#runtimeMenu');
  const continuation = continuationAvailability(current(), !!generation);
  if (!continuation.action) return;
  const label = continuation.action === 'continue_incomplete' ? '继续未完成' : '继续故事';
  menu.innerHTML = '<strong>故事操作</strong>' +
    '<button type="button" role="menuitem" data-story-runtime-action="' + continuation.action + '">' + label + '</button>' +
    '<button type="button" role="menuitem" data-story-runtime-action="exit_story">退出故事模式</button>';
  showSurfaceMenu(menu); anchor.setAttribute('aria-expanded', 'true');
  if (!mobile.matches) {
    const rect = anchor.getBoundingClientRect(), width = Math.min(220, window.innerWidth - 20);
    const height = menu.getBoundingClientRect().height || 180;
    menu.style.left = Math.max(10, Math.min(rect.left, window.innerWidth - width - 10)) + 'px';
    menu.style.top = (rect.top >= height + 10 ? rect.top - height - 6 : rect.bottom + 6) + 'px';
  }
  if (!mobile.matches) menu.querySelector('button')?.focus();
}
function closeStoryMenu(restoreFocus = false) {
  hideSurfaceMenu($('#storyMenu'));
  $('#mobileStoryButton').setAttribute('aria-expanded', 'false');
  if (restoreFocus) $('#mobileStoryButton').focus();
}
function storyAction(actionId, label, { primary = false, disabled = false, detail = '' } = {}) {
  return '<button class="story-menu-action' + (primary ? ' primary' : '') + '" type="button" data-story-runtime-action="' + actionId + '"' +
    (disabled ? ' disabled' : '') + '><span>' + escapeHtml(label) + '</span>' + (detail ? '<small>' + escapeHtml(detail) + '</small>' : '') + '</button>';
}
function startWritingAvailability(chat) {
  if (generation) return { enabled: false, reason: '等待当前回复完成' };
  const hasPremise = visibleConversationPath(chat).some(message => message.role === 'user'
    && !isRuntimeControlMessage(message) && message.status === 'complete' && message.content.trim());
  if (!hasPremise) return { enabled: false, reason: '请先提供一些故事想法' };
  return { enabled: true, reason: '' };
}
function startWritingAction(chat) {
  const availability = startWritingAvailability(chat);
  return storyAction('start_writing', '开始正文', {
    primary: true, disabled: !availability.enabled, detail: availability.reason,
  });
}
function storyMemoryAction(canUpdate, primary = false, label = '更新记忆') {
  const disabled = storyMemoryBusy || !canUpdate;
  const progress = storyMemoryProgress;
  const detail = storyMemoryBusy
    ? (progress?.total > 1 ? `正在整理故事记忆 ${progress.index}/${progress.total}` : '正在处理')
    : generation ? '等待当前回复完成' : canUpdate ? '' : '暂无可更新内容';
  return '<button class="story-menu-action' + (primary ? ' primary' : '') + '" type="button" data-update-story-memory' +
    (disabled ? ' disabled' : '') + '><span>' + (storyMemoryBusy ? '正在更新…' : escapeHtml(label)) + '</span>' +
    (detail ? '<small>' + escapeHtml(detail) + '</small>' : '') + '</button>';
}
function storyMemoryFailureHtml(chatId) {
  const failure = storyMemoryFailures.get(chatId);
  if (!failure) return '';
  return '<div class="story-memory-failure" role="status"><strong>上次更新失败：' + escapeHtml(failure.code) + '</strong>' +
    '<p>' + escapeHtml(failure.message) + '</p><small>错误代码：' + escapeHtml(failure.code) + '</small></div>';
}
function storyStabilityControl(chat) {
  const selected = storyRuntimeStability(chat);
  return '<section class="story-stability-control" aria-labelledby="storyStabilityLabel"><div><strong id="storyStabilityLabel">故事稳定度</strong>' +
    '<small>控制补全与推进幅度，不改变已建立事实。</small></div><div class="story-stability-options" role="group" aria-label="故事稳定度">' +
    STORY_STABILITY_OPTIONS.map(option => '<button type="button" data-story-stability="' + option.id + '" aria-pressed="' +
      String(option.id === selected) + '"' + (option.id === selected ? ' class="active"' : '') + '>' + escapeHtml(option.label) + '</button>').join('') +
    '</div></section>';
}
function storyStateContent(snapshot) {
  const view = storyPanelView(snapshot);
  if (!view) return '<div class="story-state-empty"><strong>尚未生成故事记忆</strong><p>更新记忆后，这里会显示当前分支中已经明确发生的故事状态。</p></div>';
  if (!view.hasDisplayableFacts) return '<div class="story-state-empty"><strong>没有可展示的有效状态</strong><p>这份故事记忆没有提取到可展示的有效状态。</p></div>';
  const sceneFacts = [
    ...(view.location ? ['地点：' + view.location] : []), ...(view.time ? ['时间：' + view.time] : []), ...view.sceneState,
  ];
  return '<div class="story-state-grid">' + [
    mobilePanelList('核心角色', view.centralCharacter ? [view.centralCharacter] : []),
    mobilePanelList('场景', sceneFacts),
    mobilePanelList('关系', [view.relationshipSummary, ...view.relationshipChanges].filter(Boolean)),
    mobilePanelList('当前状态', view.currentState),
    mobilePanelList('衣着与外观', view.appearance),
    mobilePanelList('重要记忆', view.importantMemories),
    mobilePanelList('未解决线索', view.unresolvedThreads),
    mobilePanelList('其他角色', view.otherCharacters),
  ].filter(Boolean).join('') + '</div>';
}
function renderStoryMenu(viewName = 'overview') {
  const menu = $('#storyMenu'), chat = current();
  if (!chat) return;
  const runtime = storyRuntimeState(chat);
  const status = runtime.mode === 'setup' ? '构思中' : runtime.mode === 'writing' ? '正文中' : '未启用';
  const messages = storyMemoryConversation(chat);
  const canUpdate = !!currentStoryAnchor(chat) && messages.some(message => message.content.trim()) && !generation;
  const memory = applicableStoryMemory(chat, storyMemorySnapshots);
  menu.dataset.view = viewName;
  if (viewName === 'state') {
    menu.innerHTML = '<header class="story-menu-head"><button class="story-menu-back" type="button" data-story-menu-back aria-label="返回">‹</button>' +
      '<div><strong>故事状态</strong><span>当前分支</span></div><button class="story-menu-close" type="button" data-close-story-menu aria-label="关闭">×</button></header>' +
      storyStateContent(memory) + storyMemoryFailureHtml(chat.id) + '<div class="story-menu-actions">' +
      storyMemoryAction(canUpdate, true, memory && !storyPanelView(memory)?.hasDisplayableFacts ? '重新更新记忆' : '更新记忆') + '</div>';
  } else {
    const continuation = continuationAvailability(chat, !!generation);
    let actions = '';
    if (!runtime.enabled) actions = storyAction('prepare_story', '开始构思', { primary: true, disabled: !!generation });
    if (runtime.mode === 'setup') actions =
      '<button class="story-menu-action" type="button" data-open-story-state><span>故事状态</span><small>' + (memory ? '查看当前状态' : '尚未生成记忆') + '</small></button>' +
      storyMemoryAction(canUpdate) +
      (continuation.action === 'continue_incomplete' ? storyAction('continue_incomplete', '继续未完成', { primary: true }) : '') +
      startWritingAction(chat) + storyAction('exit_story', '退出故事模式');
    if (runtime.mode === 'writing') actions =
      '<button class="story-menu-action" type="button" data-open-story-state><span>故事状态</span><small>' + (memory ? '查看当前状态' : '尚未生成记忆') + '</small></button>' +
      storyMemoryAction(canUpdate) +
      (continuation.action ? storyAction(continuation.action,
        continuation.action === 'continue_incomplete' ? '继续未完成' : '继续故事', { primary: true }) : '') +
      storyAction('exit_story', '退出故事模式');
    menu.innerHTML = '<header class="story-menu-head"><div><strong>故事</strong><span>状态：' + status + '</span></div>' +
      '<button class="story-menu-close" type="button" data-close-story-menu aria-label="关闭">×</button></header>' +
      storyStabilityControl(chat) + storyMemoryFailureHtml(chat.id) + '<div class="story-menu-actions">' + actions + '</div>';
  }
  repositionActiveSurfaceMenu();
}
function openStoryMenu() {
  renderStoryMenu('overview'); showSurfaceMenu($('#storyMenu'));
  $('#mobileStoryButton').setAttribute('aria-expanded', 'true');
}
async function changeStoryStability(stability) {
  const chat = current();
  if (!setStoryRuntimeStability(chat, stability)) return;
  renderStoryMenu($('#storyMenu').dataset.view || 'overview');
  await persistChat(chat);
}
async function runStoryRuntimeAction(actionId) {
  if (generation) return;
  const chat = current(), runtime = storyRuntimeState(chat);
  if (actionId === 'exit_story') {
    if (!runtime.enabled) return;
    setStoryRuntimeMode(chat, 'disabled', actionId);
    closeRuntimeMenu(); closeStoryMenu(); renderConversation(); await persistChat(chat); toast('已退出故事模式'); return;
  }
  if (actionId === 'prepare_story') {
    if (runtime.enabled) return;
    setStoryRuntimeMode(chat, 'setup', actionId); renderConversation(); await persistChat(chat);
    if (!$('#storyMenu').hidden) renderStoryMenu();
    toast('已进入构思模式'); return;
  }
  if (actionId === 'continue_incomplete') {
    if (continuationAvailability(chat, false).action !== 'continue_incomplete') return;
    const assistant = visibleConversationPath(chat).filter(message => message.role === 'assistant').at(-1);
    const variant = activeAssistantVariant(assistant);
    if (!assistant || !variant?.content?.trim()) return;
    const control = createRuntimeControl(actionId, variant.id);
    chat.messages.push(control);
    selectUserChild(chat, control.id);
    closeRuntimeMenu(); closeStoryMenu(); renderConversation(true); await persistChat(chat);
    void generate(chat, control, null, null, null, actionId);
    return;
  }
  if ((actionId === 'start_writing' && runtime.mode !== 'setup')
    || !['start_writing', 'continue_story', 'continue_incomplete'].includes(actionId)
    || (actionId !== 'start_writing' && runtime.mode !== 'writing')) return;
  const assistant = visibleConversationPath(chat).filter(message => message.role === 'assistant').at(-1);
  const variant = activeAssistantVariant(assistant);
  if (!assistant || !variant || (actionId === 'start_writing' && !startWritingAvailability(chat).enabled)
    || (actionId !== 'start_writing' && continuationAvailability(chat, false).action !== actionId)) return;
  const control = createRuntimeControl(actionId, variant.id);
  chat.messages.push(control);
  selectUserChild(chat, control.id);
  if (actionId === 'start_writing') setStoryRuntimeMode(chat, 'writing', actionId, control.id);
  closeRuntimeMenu(); closeStoryMenu(); renderConversation(true); await persistChat(chat);
  void generate(chat, control, null, null, null, actionId);
}

async function saveActiveStyleReference(chat, message) {
  const variant = activeAssistantVariant(message);
  if (!variant?.content || ['sending', 'generating'].includes(variant.status)) return;
  if (styleReferences.some(reference => reference.sourceVariantId === variant.id)) {
    toast('这条回复已经保存为风格参考。'); return;
  }
  const reference = {
    id: uniqueId(), content: variant.content, createdAt: new Date().toISOString(), sourceModel: variant.model || chat.model,
    sourceChatId: chat.id, sourceAssistantTurnId: message.id, sourceVariantId: variant.id,
  };
  try {
    const result = await saveStyleReference(reference);
    if (result.status === 'limit') { toast('最多可以保存 5 条风格参考。请先删除一条再继续保存。'); return; }
    if (result.status === 'duplicate') { toast('这条回复已经保存为风格参考。'); return; }
    styleReferences.push(result.reference); styleReferences.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    renderConversation(); syncSettingsUi(); toast('已保存为风格参考');
  } catch { toast('保存失败，请稍后重试。'); }
}
$('#composerForm').addEventListener('submit', async event => {
  event.preventDefault();
  const chat = current(), files = pendingFiles(chat), user = createMessage('user', input.value.trim());
  if (generation || editingId || files.some(item => item.busy) || !user.content && !files.length) return;
  if (imageModeOn(chat)) {
    if (!user.content) { toast('请写下想怎么改这张图片。'); return; }
    if (user.content.length > MAX_IMAGE_PROMPT_CHARS) { toast(`图片描述请控制在 ${MAX_IMAGE_PROMPT_CHARS} 字以内。`); return; }
    if (files.length && !pendingPicture(chat)) { toast('画图时只能附一张图片。想让模型读文件，请先关闭画图。'); return; }
    user.imageRequest = { baseId: imageToEdit(chat)?.id ?? null };
  }
  if (files.length) user.attachments = files.map(item => item.attachment);
  const storing = files.length ? storeAssets(files.map(item => item.record)) : true;
  chat.pendingFiles = []; chat.fileErrors = [];
  chat.imageMode = undefined; chat.imageFresh = false;
  const leafAssistant = visibleConversationPath(chat).filter(message => message.role === 'assistant').at(-1);
  user.parentVariantId = leafAssistant ? activeAssistantVariant(leafAssistant).id : null;
  chat.messages.push(user);
  selectUserChild(chat, user.id);
  if (!chat.demo && chat.titleInitialized === false && chat.messages.length === 1) {
    chat.title = titleFromMessage(user.content || user.attachments?.[0].name) || formatLocalChatTitle(user.createdAt);
    chat.titleInitialized = true;
  }
  chat.updatedAt = user.createdAt;
  chat.draft = ''; input.value = ''; renderHistory(); renderConversation(true); syncPendingFiles();
  if (!await storing) toast('附件没能存到这台设备，关闭页面后会消失。');
  await persistChat(chat); void generate(chat, user);
});
$('#sendButton').addEventListener('click', () => { if (generation?.chatId === activeChat) stopGeneration(); });
input.addEventListener('input', () => { current().draft = input.value; syncComposer(); });
// The phone composer folds when it loses focus, which would move these buttons away from under the tap.
for (const control of [$('#imageMode'), $('#imageBaseToggle'), $('#attachFiles'), $('#pendingFiles')]) control.addEventListener('mousedown', event => event.preventDefault());
$('#attachFiles').addEventListener('click', () => $('#fileInput').click());
$('#fileInput').addEventListener('change', event => {
  const files = [...event.target.files];
  event.target.value = ''; void addFiles(files);
});
$('#pendingFiles').addEventListener('click', event => {
  const button = event.target.closest('[data-remove-file]');
  if (button) removePendingFile(button.closest('[data-pending-file]').dataset.pendingFile);
});
input.addEventListener('paste', event => {
  const files = [...(event.clipboardData?.files || [])];
  // Copying from Word or a web page brings a picture of the text along. Then the text is what was meant.
  if (!files.length || event.clipboardData.getData('text/plain')) return;
  event.preventDefault(); void addFiles(files);
});
const dragsFiles = event => [...(event.dataTransfer?.types || [])].includes('Files');
$('.main-panel').addEventListener('dragover', event => { if (dragsFiles(event)) event.preventDefault(); });
$('.main-panel').addEventListener('drop', event => {
  if (!dragsFiles(event)) return;
  event.preventDefault(); void addFiles(event.dataTransfer.files);
});
$('#imageMode').addEventListener('click', () => {
  const chat = current();
  chat.imageMode = !imageModeOn(chat); chat.imageFresh = false;
  closeThinkingMenu(); syncImageMode(); input.focus();
});
$('#creditBalance').addEventListener('click', () => void creditMeter.refresh());
// Coming back from topping up in another tab should show the new balance.
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') void creditMeter.refreshIfStale(); });
$('#imageBaseToggle').addEventListener('click', () => {
  const chat = current();
  chat.imageFresh = !chat.imageFresh; syncImageMode(); input.focus();
});
input.addEventListener('keydown', event => {
  // Touch keyboards have no Shift+Enter, so there Return adds a line and the button sends.
  if (touchKeyboard.matches) return;
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault(); if (!generation) $('#composerForm').requestSubmit();
  }
});
$('#newChatButton').addEventListener('click', () => void newChat());
$('#mobileNewChat').addEventListener('click', () => {
  // An untouched chat is already a new one; do not pile up empties.
  if (current().messages.length) void newChat(); else input.focus();
});
$('#chatSearch').addEventListener('input', renderHistory);
$('#chatMenu').addEventListener('click', event => {
  const command = event.target.closest('[data-chat-command]')?.dataset.chatCommand;
  if (!command) return;
  const { chatId } = $('#chatMenu').dataset;
  closeChatMenu();
  if (command === 'rename') renameChat(chatId); else void removeChat(chatId);
});
$('#modelButton').addEventListener('click', () => setModelMenu(!$('#modelMenu').classList.contains('open'), true));
$('#modelMenu').addEventListener('click', event => {
  const option = event.target.closest('[data-model]');
  if (!option || generation || !modelCatalog.has(option.dataset.model)) return;
  current().model = option.dataset.model; void persistChat(current());
  syncModel(); syncSettingsUi(); setModelMenu(false); renderConversation(); $('#modelButton').focus();
});
$('#modelMenu').addEventListener('keydown', event => {
  if (!['ArrowDown','ArrowUp','Home','End'].includes(event.key)) return;
  event.preventDefault(); const options = $$('.model-option'), index = options.indexOf(document.activeElement);
  options[event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length].focus();
});
document.addEventListener('click', event => {
  if (!event.target.closest('.model-wrap')) setModelMenu(false);
  if (!event.target.closest('.thinking-control')) closeThinkingMenu();
  if (!mobile.matches && !event.target.closest('#regenerateMenu') && !event.target.closest('[data-action="regenerate"]')) closeRegenerateMenu();
  if (!mobile.matches && !event.target.closest('#runtimeMenu') && !event.target.closest('[data-open-runtime-menu]')) closeRuntimeMenu();
  if (!mobile.matches && !event.target.closest('#chatMenu') && !event.target.closest('.chat-more')) closeChatMenu();
});
$('#openSidebar').addEventListener('click', openSidebar);
$('#closeSidebar').addEventListener('click', () => closeSidebar(true));
$('#mobileScrim').addEventListener('click', () => closeSidebar(true));
mobile.addEventListener('change', event => {
  closeSidebar(); closeRegenerateMenu(); closeRuntimeMenu(); closeStoryMenu(); closeChatMenu(); storyPanelExpanded = !event.matches; renderConversation();
});
$('#settingsButton').addEventListener('click', () => { closeSidebar(); closeRegenerateMenu(); closeRuntimeMenu(); closeStoryMenu(); syncSettingsUi(); $('#settingsDialog').showModal(); });
$('#settingsDialog').addEventListener('close', () => { if (mobile.matches) $('#openSidebar').focus(); });
$('#quickTheme').addEventListener('click', () => setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'));
$$('[data-theme-choice]').forEach(button => button.addEventListener('click', () => setTheme(button.dataset.themeChoice)));
$$('[data-mobile-density]').forEach(button => button.addEventListener('click', () => updateGlobalSettings({
  mobileDisplay: { ...globalSettings.mobileDisplay, density: button.dataset.mobileDensity },
})));
$$('[data-chat-text-size]').forEach(button => button.addEventListener('click', () => updateGlobalSettings({
  mobileDisplay: { ...globalSettings.mobileDisplay, chatTextSize: button.dataset.chatTextSize },
})));
$('#generateSettingsCode').addEventListener('click', () => {
  try {
    const code = createSettingsCode({
      settings: globalSettings,
      theme: document.documentElement.dataset.theme,
    });
    $('#settingsCodeOutput').value = code;
    $('#settingsCodeOutputWrap').hidden = false;
    toast('配置码已生成');
  } catch {
    toast('无法生成配置码，当前设置未受影响。');
  }
});
$('#copySettingsCode').addEventListener('click', async () => {
  const field = $('#settingsCodeOutput');
  if (!field.value) return;
  try {
    if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
    await navigator.clipboard.writeText(field.value);
    toast('配置码已复制');
  } catch {
    field.focus(); field.select(); field.setSelectionRange(0, field.value.length);
    toast('无法自动复制，请手动复制。');
  }
});
$('#importSettingsCode').addEventListener('click', () => {
  let imported;
  try {
    imported = parseSettingsCode($('#settingsCodeInput').value);
  } catch (error) {
    toast(error instanceof SettingsCodeError && error.code === 'UNSUPPORTED_VERSION'
      ? '这个配置码版本暂不受支持。' : '无法导入这个配置码。');
    return;
  }
  const confirmed = window.confirm(
    '将导入以下 My AI Chat 配置：\n\n' +
    '模型与生成设置\nSystem Instruction\nSafety Settings\n主题\n手机显示设置\n\n' +
    '聊天记录、Story Memory 和壁纸不会被修改。'
  );
  if (!confirmed) return;
  const defaultModel = availableDefaultModel(imported.settings.defaultModel, modelCatalog);
  globalSettings = saveGlobalSettings({ ...imported.settings, defaultModel });
  applyMobileDisplayPreferences(globalSettings);
  if (API_CHANNELS.includes(globalSettings.apiChannel)) modelCatalog.setChannel(globalSettings.apiChannel);
  setTheme(imported.theme);
  syncSettingsUi();
  $('#settingsCodeInput').value = '';
  toast('配置已导入，新设置已经生效。');
});
$('#exportBackup').addEventListener('click', async () => {
  if (dataTransferBusy || generation) return;
  dataTransferBusy = true; syncSettingsUi();
  try {
    const list = [...chats.values()];
    const { images, skipped } = list.some(chat => chatAssetIds(chat).length) ? await collectBackupImages(list) : { images: [], skipped: 0 };
    const backup = createBackup({
      chats: list,
      images,
      settings: globalSettings,
      activeChatId: activeChat,
      theme: document.documentElement.dataset.theme,
    });
    downloadBackup(backup);
    toast(skipped ? `Backup downloaded without ${skipped} older pictures or files` : 'Backup downloaded');
  } catch {
    toast('Backup could not be exported. Please try again.');
  } finally {
    dataTransferBusy = false; syncSettingsUi();
  }
});
$('#importBackup').addEventListener('click', () => { if (!dataTransferBusy && !generation) $('#backupInput').click(); });
$('#backupInput').addEventListener('change', async event => {
  const file = event.target.files?.[0];
  event.target.value = '';
  if (!file || dataTransferBusy || generation) return;
  dataTransferBusy = true; syncSettingsUi();
  try {
    const jsonType = !file.type || file.type === 'application/json' || file.name.toLowerCase().endsWith('.json');
    if (!jsonType || !file.size || file.size > MAX_BACKUP_BYTES) throw new Error('Invalid backup file');
    const backup = parseBackupText(await file.text());
    const exported = new Date(backup.exportedAt).toLocaleString();
    const confirmed = window.confirm(
      `Import backup from ${exported}\n${backup.chats.length} chats found.\n\n` +
      'This will merge the backup with your current chats. Existing newer chats will be kept.'
    );
    if (!confirmed) return;
    const previousActiveChat = activeChat;
    const result = await mergeBackup(backup);
    chats.clear();
    for (const chat of result.chats) chats.set(chat.id, ensureBranchLineage(chat));
    globalSettings = result.settings;
    applyMobileDisplayPreferences(globalSettings);
    activeChat = result.activeChatId && chats.has(result.activeChatId)
      ? result.activeChatId
      : chats.has(previousActiveChat) ? previousActiveChat : chats.keys().next().value;
    rememberActiveChat(activeChat);
    if (result.theme) setTheme(result.theme);
    clearHistoricalEdit(); input.value = current()?.draft || '';
    syncModel(); renderHistory(); renderConversation(); syncPendingFiles(); syncSettingsUi();
    $('#settingsDialog').close();
    toast(`Backup imported · ${result.added} added, ${result.updated} updated`);
  } catch {
    toast('This backup file could not be imported.');
  } finally {
    dataTransferBusy = false; syncSettingsUi();
  }
});
$('#requestStoragePersistence').addEventListener('click', async () => {
  if (persistenceRequestBusy) return;
  persistenceRequestBusy = true; syncSettingsUi();
  persistenceStatus = await requestStoragePersistence();
  persistenceRequestBusy = false; syncSettingsUi();
});
$('#styleReferenceList').addEventListener('click', async event => {
  const button = event.target.closest('[data-delete-style-reference]');
  if (!button) return;
  const id = button.dataset.deleteStyleReference;
  button.disabled = true;
  try {
    await deleteStyleReference(id);
    styleReferences = styleReferences.filter(reference => reference.id !== id);
    syncSettingsUi(); renderConversation();
  } catch {
    button.disabled = false; toast('删除失败，请稍后重试。');
  }
});
$('#chooseWallpaper').addEventListener('click', () => { if (!wallpaperBusy) $('#wallpaperInput').click(); });
$('#wallpaperInput').addEventListener('change', async event => {
  const file = event.target.files?.[0];
  event.target.value = '';
  if (!file || wallpaperBusy) return;
  wallpaperBusy = true; syncSettingsUi();
  try {
    validateWallpaperFile(file);
    await decodeWallpaperImage(file);
    const saved = await saveWallpaperAsset(file);
    wallpaperPresenter.show(saved);
    wallpaperRecord = saved;
    toast('Chat wallpaper updated');
  } catch (error) {
    const friendly = error?.message?.startsWith('Choose a ') || error?.message?.startsWith('This image') || error?.message?.startsWith('Wallpaper images')
      ? error.message
      : 'Wallpaper could not be saved. Your previous wallpaper is unchanged.';
    toast(friendly);
  } finally {
    wallpaperBusy = false; syncSettingsUi();
  }
});
$('#removeWallpaper').addEventListener('click', async () => {
  if (!wallpaperRecord || wallpaperBusy) return;
  wallpaperBusy = true; syncSettingsUi();
  try {
    await deleteWallpaperAsset();
    wallpaperPresenter.clear();
    wallpaperRecord = null;
    toast('Chat wallpaper removed');
  } catch {
    toast('Wallpaper could not be removed. Please try again.');
  } finally {
    wallpaperBusy = false; syncSettingsUi();
  }
});
$('#defaultModelSetting').addEventListener('change', event => updateGlobalSettings({ defaultModel: event.target.value }));
$('#refreshModels').addEventListener('click', async () => {
  if (modelCatalogBusy) return;
  modelCatalogBusy = true; syncSettingsUi();
  try {
    await modelCatalog.refresh({ force: true });
    ensureAvailableDefaultModel(true);
    syncModel(); syncSettingsUi();
    toast('Models updated.');
  } catch {
    toast('Could not refresh models. Existing models are still available.');
  } finally {
    modelCatalogBusy = false; syncSettingsUi();
  }
});
$('#systemInstructionSetting').addEventListener('input', event => {
  globalSettings = saveGlobalSettings({ ...globalSettings, systemInstruction: event.target.value });
  $('#systemInstructionCount').textContent = globalSettings.systemInstruction.length + ' / ' + MAX_SYSTEM_INSTRUCTION_LENGTH;
});
$('#clearSystemInstruction').addEventListener('click', () => updateGlobalSettings({ systemInstruction: '' }));
$('#contextLimitSetting').addEventListener('change', event => updateGlobalSettings({ contextLimit: event.target.value }));
// iPhone Safari delivers two clicks for one tap on a checkbox inside its label.
// The extra click is cancelled so it does not toggle the control back.
let webSearchToggleLocked = false;
$('#webSearchSetting').addEventListener('click', event => {
  if (webSearchToggleLocked) {
    event.preventDefault();
    const input = event.target;
    queueMicrotask(() => { input.checked = globalSettings.webSearch !== 'off'; });
    return;
  }
  webSearchToggleLocked = true;
  queueMicrotask(() => { webSearchToggleLocked = false; });
  updateGlobalSettings({ webSearch: event.target.checked ? 'on' : 'off' });
});
$('#maxOutputTokensSetting').addEventListener('change', event => {
  const value = event.target.value.trim();
  updateGlobalSettings({ maxOutputTokens: value ? Number(value) : null });
});
$('#thinkingLevelSetting').addEventListener('change', event => updateGlobalSettings({ thinkingLevel: event.target.value }));
$('#thinkingMode').addEventListener('click', () => {
  if ($('#thinkingMode').disabled) return;
  const menu = $('#thinkingMenu');
  menu.hidden = !menu.hidden;
  $('#thinkingMode').setAttribute('aria-expanded', String(!menu.hidden));
  if (!menu.hidden) menu.querySelector('[aria-selected="true"]')?.focus();
});
$('#thinkingMenu').addEventListener('click', event => {
  const option = event.target.closest('[data-thinking-level]');
  if (!option) return;
  updateGlobalSettings({ thinkingLevel: option.dataset.thinkingLevel });
  closeThinkingMenu();
});
$('#apiChannelToolbar').addEventListener('change', event => applyApiChannel(event.target.value));
for (const input of document.querySelectorAll('[name="apiChannelSetting"]')) {
  input.addEventListener('change', () => { if (input.checked) applyApiChannel(input.value); });
}
const updateSamplingEnabled = event => {
  const enabled = event.target.checked;
  if (globalSettings.samplingOverrides.enabled === enabled) return;
  updateGlobalSettings({ samplingOverrides: { ...globalSettings.samplingOverrides, enabled } });
};
// Same iPhone double-click as the web search switch. Change events stay for tests and keyboards.
let samplingToggleLocked = false;
$('#samplingEnabledSetting').addEventListener('click', event => {
  if (samplingToggleLocked) {
    event.preventDefault();
    const input = event.target;
    queueMicrotask(() => { input.checked = globalSettings.samplingOverrides.enabled === true; });
    return;
  }
  samplingToggleLocked = true;
  queueMicrotask(() => { samplingToggleLocked = false; });
  updateSamplingEnabled(event);
});
$('#samplingEnabledSetting').addEventListener('change', event => {
  if (samplingToggleLocked) return;
  updateSamplingEnabled(event);
});
$('#safetyModeSetting').addEventListener('change', event => updateGlobalSettings({
  safetySettings: { ...globalSettings.safetySettings, mode: event.target.value },
}));
$('#safetyCustomFields').addEventListener('click', event => {
  const button = event.target.closest('[data-safety-category][data-safety-threshold]');
  if (!button) return;
  updateGlobalSettings({
    safetySettings: { ...globalSettings.safetySettings, [button.dataset.safetyCategory]: button.dataset.safetyThreshold },
  });
});
for (const [selector, key] of [['#temperatureSetting', 'temperature'], ['#topPSetting', 'topP'], ['#topKSetting', 'topK']]) {
  $(selector).addEventListener('change', event => updateGlobalSettings({
    samplingOverrides: { ...globalSettings.samplingOverrides, [key]: Number(event.target.value) },
  }));
}
$('#resetGlobalSettings').addEventListener('click', () => {
  globalSettings = resetGlobalSettings(); applyMobileDisplayPreferences(globalSettings); syncSettingsUi(); toast('Settings reset to defaults');
});
async function copy(text) {
  try {
    if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
    else {
      const field = document.createElement('textarea'), focused = document.activeElement;
      field.value = text; field.style.cssText = 'position:fixed;left:-9999px'; document.body.append(field);
      field.select(); const success = document.execCommand('copy'); field.remove(); focused?.focus();
      if (!success) throw new Error('Clipboard unavailable');
    }
    toast('Copied to clipboard');
  }
  catch { toast('Clipboard unavailable. Please select and copy the text.'); }
}
conversation.addEventListener('click', async event => {
  const starter = event.target.closest('[data-starter]');
  if (starter) {
    input.value = STARTER_PROMPTS[starter.dataset.starter].prompt; current().draft = input.value;
    syncComposer(); input.focus(); input.setSelectionRange(input.value.length, input.value.length);
    return;
  }
  const runtimeAction = event.target.closest('[data-story-runtime-action]');
  if (runtimeAction) { void runStoryRuntimeAction(runtimeAction.dataset.storyRuntimeAction); return; }
  const runtimeMenuTrigger = event.target.closest('[data-open-runtime-menu]');
  if (runtimeMenuTrigger) { openRuntimeMenu(runtimeMenuTrigger); return; }
  if (event.target.closest('[data-toggle-story-panel]')) {
    storyPanelExpanded = !storyPanelExpanded; renderConversation(); return;
  }
  if (event.target.closest('[data-update-story-memory]')) { void updateStoryMemory(); return; }
  const codeCopy = event.target.closest('[data-code-copy]');
  if (codeCopy) { void copy($('code', codeCopy.closest('.code-block')).textContent); return; }
  const button = event.target.closest('[data-action]');
  const article = button?.closest('[data-message-id]');
  if (!article) return;
  const chat = current(), message = chat.messages.find(m => m.id === article.dataset.messageId);
  if (!message) return;
  switch (button.dataset.action) {
    case 'copy': void copy(message.role === 'assistant' ? activeAssistantVariant(message).content : message.content); break;
    case 'like': case 'dislike':
      {
        const target = message.role === 'assistant' ? activeAssistantVariant(message) : message;
        target.feedback = target.feedback === button.dataset.action ? null : button.dataset.action;
      }
      updateMessage(chat.id, message); void persistChat(chat); break;
    case 'regenerate': {
      const variant = activeAssistantVariant(message);
      const request = chat.messages.find(item => item.id === message.parentUserId);
      if (request?.imageRequest || variant.status === 'error' || variant.status === 'stopped') void retry(message.id);
      else openRegenerateMenu(message.id, button);
      break;
    }
    case 'continue-incomplete':
      void runStoryRuntimeAction('continue_incomplete');
      break;
    case 'save-style': void saveActiveStyleReference(chat, message); break;
    case 'save-image': {
      const saved = await saveImageToDevice(activeAssistantVariant(message).image?.id, { preferShare: touchKeyboard.matches });
      if (!saved) toast('这张图片不在这台设备上。');
      break;
    }
    case 'variant-prev': case 'variant-next': {
      if (generation || !Array.isArray(message.variants)) return;
      const index = message.variants.findIndex(variant => variant.id === message.activeVariantId);
      const next = index + (button.dataset.action === 'variant-next' ? 1 : -1);
      if (next < 0 || next >= message.variants.length) return;
      message.activeVariantId = message.variants[next].id;
      renderConversation(); void persistChat(chat); break;
    }
    case 'user-variant-prev': case 'user-variant-next': {
      if (generation || editingId || storyMemoryBusy) return;
      const siblings = userSiblingTurns(chat, message);
      const index = siblings.findIndex(user => user.id === message.id);
      const next = index + (button.dataset.action === 'user-variant-next' ? 1 : -1);
      if (index < 0 || next < 0 || next >= siblings.length || !selectUserChild(chat, siblings[next].id)) return;
      renderConversation(); void persistChat(chat); break;
    }
    case 'edit':
      if (generation || storyMemoryBusy) return;
      beginHistoricalEdit(chat, message); syncComposer(); renderConversation();
      {
        const editor = $('textarea', $('[data-message-id="' + message.id + '"]'));
        resizeEditTextarea(editor); editor?.focus(); setTimeout(keepEditControlsVisible, 0);
      }
      break;
    case 'edit-cancel': clearHistoricalEdit(); syncComposer(); renderConversation(); break;
    case 'edit-save': {
      if (generation || storyMemoryBusy) return;
      const editor = $('textarea', article);
      if (editDraft?.chatId === chat.id && editDraft.messageId === message.id) editDraft.draftContent = editor.value;
      const value = (editDraft?.draftContent ?? editor.value).trim();
      if (!value && (!message.attachments || message.imageRequest)) return;
      if (value === message.content.trim()) {
        clearHistoricalEdit(); syncComposer(); renderConversation(); break;
      }
      const revision = createMessage('user', value);
      revision.parentVariantId = message.parentVariantId ?? null;
      if (message.imageRequest) revision.imageRequest = { ...message.imageRequest };
      if (message.attachments) revision.attachments = message.attachments;
      chat.messages.push(revision);
      if (!selectUserChild(chat, revision.id)) {
        chat.messages.pop(); toast('无法创建新的用户分支。'); return;
      }
      clearHistoricalEdit(); syncComposer(); renderConversation(true);
      await persistChat(chat); void generate(chat, revision); break;
    }
  }
});
conversation.addEventListener('input', event => {
  const editor = event.target.closest?.('.edit-area textarea');
  if (editor && editDraft?.chatId === activeChat && editDraft.messageId === editor.closest('[data-message-id]')?.dataset.messageId) {
    editDraft.draftContent = editor.value;
  }
  resizeEditTextarea(event.target);
});
document.addEventListener('keydown', event => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k' && !$('#settingsDialog').open) { event.preventDefault(); void newChat(); }
  if (event.key === 'Escape' && !$('#chatMenu').hidden) { closeChatMenu(); return; }
  if (event.key === 'Escape') { closeSidebar(true); setModelMenu(false); closeRegenerateMenu(true); closeRuntimeMenu(true); closeStoryMenu(true); }
  if (event.key === 'Tab' && mobile.matches && $('#sidebar').classList.contains('open')) {
    const controls = $$('button:not([disabled]),input', $('#sidebar')).filter(el => el.getClientRects().length);
    if (event.shiftKey && document.activeElement === controls[0]) { event.preventDefault(); controls.at(-1).focus(); }
    else if (!event.shiftKey && document.activeElement === controls.at(-1)) { event.preventDefault(); controls[0].focus(); }
  }
});
$('#regenerateMenu').addEventListener('click', event => {
  const option = event.target.closest('[data-regeneration-reason]');
  if (!option) return;
  const messageId = $('#regenerateMenu').dataset.messageId;
  const reason = option.dataset.regenerationReason;
  closeRegenerateMenu();
  if (messageId) void retry(messageId, reason);
});
$('#runtimeMenu').addEventListener('click', event => {
  const option = event.target.closest('[data-story-runtime-action]');
  if (option) void runStoryRuntimeAction(option.dataset.storyRuntimeAction);
});
$('#mobileStoryButton').addEventListener('click', () => {
  if ($('#storyMenu').hidden) openStoryMenu(); else closeStoryMenu(true);
});
$('#storyMenu').addEventListener('click', event => {
  if (event.target.closest('[data-close-story-menu]')) { closeStoryMenu(true); return; }
  if (event.target.closest('[data-story-menu-back]')) { renderStoryMenu('overview'); return; }
  if (event.target.closest('[data-open-story-state]')) { renderStoryMenu('state'); return; }
  if (event.target.closest('[data-update-story-memory]')) { void updateStoryMemory(); return; }
  const stabilityButton = event.target.closest('[data-story-stability]');
  if (stabilityButton) { void changeStoryStability(stabilityButton.dataset.storyStability); return; }
  const actionButton = event.target.closest('[data-story-runtime-action]');
  if (actionButton) void runStoryRuntimeAction(actionButton.dataset.storyRuntimeAction);
});
$('#sheetScrim').addEventListener('click', () => {
  closeChatMenu(); closeRegenerateMenu(); closeRuntimeMenu(); closeStoryMenu();
});
conversation.addEventListener('scroll', syncScrollToBottomButton, { passive: true });
$('#scrollToBottom').addEventListener('click', () => {
  scrollConversationToBottom(conversation, matchMedia('(prefers-reduced-motion: reduce)').matches);
});
window.addEventListener('resize', repositionActiveSurfaceMenu);
window.addEventListener('orientationchange', repositionActiveSurfaceMenu);
window.visualViewport?.addEventListener('resize', () => { repositionActiveSurfaceMenu(); keepEditControlsVisible(); });
window.visualViewport?.addEventListener('scroll', () => { repositionActiveSurfaceMenu(); keepEditControlsVisible(); });
new ResizeObserver(() => {
  const composerHeight = Math.ceil($('.composer-dock').getBoundingClientRect().height);
  const follow = shouldFollowStreaming(conversation);
  conversation.style.paddingBottom = composerHeight + 28 + 'px';
  $('#toast').style.setProperty('--composer-height', composerHeight + 'px');
  if (follow) conversation.scrollTop = conversation.scrollHeight;
  $('#scrollToBottom').style.bottom = 'calc(' + (composerHeight + 14) + 'px + env(safe-area-inset-bottom, 0px))';
  syncScrollToBottomButton();
}).observe($('.composer-dock'));
window.addEventListener('pagehide', event => { if (!event.persisted) wallpaperPresenter.dispose(); });
async function initializeApp() {
  let initialChats;
  try { initialChats = await loadOrSeedChats(createDemoChats); }
  catch {
    storageWarningShown = true;
    initialChats = createDemoChats();
    setTimeout(() => toast('Local storage is unavailable. This session will remain in memory only.'), 0);
  }
  for (const chat of initialChats) {
    chats.set(chat.id, ensureBranchLineage(chat));
    if (!chat.demo) chat.scrollTop = null; // Reopen at the latest message.
    // Nothing can still be generating after a reload, so offer Retry instead of an endless spinner.
    for (const message of chat.messages) for (const variant of assistantVariants(message)) {
      if (['sending', 'generating'].includes(variant.status)) variant.status = 'stopped';
    }
  }
  try { storyMemorySnapshots = await loadStoryMemories(); storyMemoryLoaded = true; }
  catch { storyMemorySnapshots = []; storyMemoryLoaded = false; }
  try { styleReferences = await loadStyleReferences(); }
  catch {
    styleReferences = [];
    setTimeout(() => toast('无法读取风格参考，但不影响正常聊天。'), 0);
  }
  let savedActiveChat;
  try { savedActiveChat = localStorage.getItem(ACTIVE_CHAT_STORAGE_KEY); } catch {}
  activeChat = savedActiveChat && chats.has(savedActiveChat) ? savedActiveChat : chats.keys().next().value;
  rememberActiveChat(activeChat);
  let theme = 'dark'; try { theme = localStorage.getItem('my-ai-chat-theme') === 'light' ? 'light' : 'dark'; } catch {}
  try {
    const storedWallpaper = await loadWallpaperAsset();
    if (storedWallpaper?.blob) {
      wallpaperPresenter.show(storedWallpaper);
      wallpaperRecord = storedWallpaper;
    }
  } catch {
    setTimeout(() => toast('Wallpaper could not be restored from this device.'), 0);
  }
  setTheme(theme); closeSidebar(); syncModel(); renderHistory(); renderConversation(!current().demo); syncComposer();
  syncSettingsUi();
  void refreshStoragePersistence();
  void creditMeter.refresh();
  void modelCatalog.autoRefresh().then(result => {
    if (!result.ok) return;
    ensureAvailableDefaultModel(true);
    syncModel(); syncSettingsUi();
  });
}

await initializeApp();
