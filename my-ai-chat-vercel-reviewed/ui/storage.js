import { DEFAULT_MODEL, isPersistableModelId } from '../shared/models.js';
import { ensureBranchLineage, sanitizeUserChildSelections } from './state.js';
import { validateStoryMemory, STORY_MEMORY_SCHEMA_VERSION } from '../shared/story-memory.js';
import { isStoryRuntimeAction, normalizeStoryRuntime } from '../shared/story-runtime.js';
import { fileAssetPrefix, storedAttachments, validAsset, validFileId } from '../shared/attachments.js';
import { imageAssetPrefix, storedImageFields, storedImageRequest, validImageId } from '../shared/image.js';
import { storedWebSearchFields } from '../shared/web-search.js';

export const CHAT_DB_NAME = 'my-ai-chat';
export const CHAT_DB_VERSION = 4;
export const CHAT_STORE_NAME = 'chats';
export const ASSET_STORE_NAME = 'assets';
export const STORY_MEMORY_STORE_NAME = 'storyMemories';
export const STYLE_REFERENCE_STORE_NAME = 'styleReferences';
export const WALLPAPER_ASSET_ID = 'chat-wallpaper';
export const CANONICAL_DEMO_ID = 'demo-welcome';

let sharedDatabase;
const validSelectionId = value => typeof value === 'string' && value.length > 0 && value.length <= 256;

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.addEventListener('success', () => resolve(request.result), { once: true });
    request.addEventListener('error', () => reject(request.error || new Error('IndexedDB request failed')), { once: true });
  });
}

function transactionDone(transaction) {
  return new Promise((resolve, reject) => {
    transaction.addEventListener('complete', resolve, { once: true });
    transaction.addEventListener('abort', () => reject(transaction.error || new Error('IndexedDB transaction aborted')), { once: true });
    transaction.addEventListener('error', () => reject(transaction.error || new Error('IndexedDB transaction failed')), { once: true });
  });
}

export function openChatDatabase(indexedDBApi = globalThis.indexedDB) {
  if (!indexedDBApi) return Promise.reject(new Error('IndexedDB is unavailable'));
  if (indexedDBApi === globalThis.indexedDB && sharedDatabase) return sharedDatabase;
  const opening = new Promise((resolve, reject) => {
    const request = indexedDBApi.open(CHAT_DB_NAME, CHAT_DB_VERSION);
    request.addEventListener('upgradeneeded', event => {
      const database = request.result;
      const oldVersion = event.oldVersion;
      // v0 → v1: conversation records. Existing v1 databases already have this store.
      if (oldVersion < 1) {
        const store = database.createObjectStore(CHAT_STORE_NAME, { keyPath: 'id' });
        store.createIndex('updatedAt', 'updatedAt');
        store.createIndex('demo', 'demo');
      }
      // v1 → v2: wallpaper and other blobs.
      if (oldVersion < 2) {
        database.createObjectStore(ASSET_STORE_NAME, { keyPath: 'id' });
      }
      // v2 → v3: branch-anchored story memory.
      if (oldVersion < 3) {
        const store = database.createObjectStore(STORY_MEMORY_STORE_NAME, { keyPath: 'id' });
        store.createIndex('chatId', 'chatId');
        store.createIndex('anchorId', 'anchorId');
        store.createIndex('updatedAt', 'updatedAt');
      }
      // v3 → v4: saved style references. Version stays at 4.
      if (oldVersion < 4) {
        const store = database.createObjectStore(STYLE_REFERENCE_STORE_NAME, { keyPath: 'id' });
        store.createIndex('createdAt', 'createdAt');
        store.createIndex('sourceVariantId', 'sourceVariantId', { unique: true });
      }
    });
    request.addEventListener('success', () => {
      const database = request.result;
      database.addEventListener('versionchange', () => database.close());
      resolve(database);
    }, { once: true });
    request.addEventListener('error', () => reject(request.error || new Error('Could not open IndexedDB')), { once: true });
    request.addEventListener('blocked', () => reject(new Error('IndexedDB upgrade is blocked')), { once: true });
  });
  if (indexedDBApi === globalThis.indexedDB) sharedDatabase = opening.catch(error => {
    sharedDatabase = undefined;
    throw error;
  });
  return opening;
}

function normalizeAssistantVariant(variant) {
  return {
    id: String(variant.id),
    content: typeof variant.content === 'string' ? variant.content : '',
    createdAt: variant.createdAt || new Date().toISOString(),
    status: typeof variant.status === 'string' ? variant.status : 'complete',
    model: isPersistableModelId(variant.model) ? variant.model : null,
    feedback: ['like', 'dislike'].includes(variant.feedback) ? variant.feedback : null,
    ...(variant.updatedAt ? { updatedAt: variant.updatedAt } : {}),
    ...(typeof variant.error === 'string' ? { error: variant.error } : {}),
    ...(typeof variant.notice === 'string' ? { notice: variant.notice } : {}),
    ...(['complete', 'max_tokens'].includes(variant.completionReason) ? { completionReason: variant.completionReason } : {}),
    ...(validSelectionId(variant.activeChildUserId) ? { activeChildUserId: variant.activeChildUserId } : {}),
    ...storedWebSearchFields(variant),
    ...storedImageFields(variant),
  };
}

function normalizeMessage(message) {
  const normalized = {
    id: String(message.id),
    role: message.role === 'assistant' ? 'assistant' : 'user',
    content: typeof message.content === 'string' ? message.content : '',
    createdAt: message.createdAt || new Date().toISOString(),
    status: typeof message.status === 'string' ? message.status : 'complete',
    model: message.role === 'assistant' && isPersistableModelId(message.model) ? message.model : null,
    feedback: ['like', 'dislike'].includes(message.feedback) ? message.feedback : null,
    ...(message.updatedAt ? { updatedAt: message.updatedAt } : {}),
    ...(typeof message.error === 'string' ? { error: message.error } : {}),
    ...(typeof message.notice === 'string' ? { notice: message.notice } : {}),
    ...(['complete', 'max_tokens'].includes(message.completionReason) ? { completionReason: message.completionReason } : {}),
    ...(message.role === 'assistant' ? { ...storedWebSearchFields(message), ...storedImageFields(message) } : {}),
    ...storedImageRequest(message),
    ...storedAttachments(message),
  };
  if (normalized.role === 'assistant' && Array.isArray(message.variants) && message.variants.length) {
    normalized.variants = message.variants.map(normalizeAssistantVariant);
    normalized.activeVariantId = normalized.variants.some(variant => variant.id === String(message.activeVariantId))
      ? String(message.activeVariantId)
      : normalized.variants[0].id;
  } else if (normalized.role === 'assistant' && validSelectionId(message.activeChildUserId)) {
    normalized.activeChildUserId = message.activeChildUserId;
  }
  if (normalized.role === 'user' && Object.hasOwn(message, 'parentVariantId')) {
    normalized.parentVariantId = message.parentVariantId == null ? null : String(message.parentVariantId);
  }
  if (normalized.role === 'user' && message.kind === 'runtime-control' && isStoryRuntimeAction(message.runtimeAction)) {
    normalized.kind = 'runtime-control';
    normalized.runtimeAction = message.runtimeAction;
    normalized.content = '';
  }
  if (normalized.role === 'assistant' && Object.hasOwn(message, 'parentUserId')) {
    normalized.parentUserId = message.parentUserId == null ? null : String(message.parentUserId);
  }
  return normalized;
}

export function storedChat(chat) {
  const stored = {
    id: String(chat.id),
    title: typeof chat.title === 'string' && chat.title ? chat.title : 'New conversation',
    createdAt: chat.createdAt || new Date().toISOString(),
    updatedAt: chat.updatedAt || chat.createdAt || new Date().toISOString(),
    model: isPersistableModelId(chat.model) ? chat.model : DEFAULT_MODEL,
    folderId: chat.folderId == null ? null : String(chat.folderId),
    messages: Array.isArray(chat.messages) ? chat.messages.map(normalizeMessage) : [],
    group: chat.group === 'Yesterday' ? 'Yesterday' : 'Today',
    demo: chat.demo === true,
    // Records created before timestamp titles have no flag, so their existing title stays locked.
    titleInitialized: chat.titleInitialized === false ? false : true,
    storyRuntime: normalizeStoryRuntime(chat.storyRuntime),
    ...(validSelectionId(chat.activeRootUserId) ? { activeRootUserId: chat.activeRootUserId } : {}),
  };
  ensureBranchLineage(stored);
  return sanitizeUserChildSelections(stored);
}

export async function loadChats(indexedDBApi = globalThis.indexedDB) {
  const database = await openChatDatabase(indexedDBApi);
  const transaction = database.transaction(CHAT_STORE_NAME, 'readonly');
  const records = await requestResult(transaction.objectStore(CHAT_STORE_NAME).getAll());
  await transactionDone(transaction);
  return records.map(record => ({ ...storedChat(record), draft: '', scrollTop: 0 }))
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
}

export async function saveChat(chat, indexedDBApi = globalThis.indexedDB) {
  const database = await openChatDatabase(indexedDBApi);
  const transaction = database.transaction(CHAT_STORE_NAME, 'readwrite');
  transaction.objectStore(CHAT_STORE_NAME).put(storedChat(chat));
  await transactionDone(transaction);
}

export async function saveChats(chatList, indexedDBApi = globalThis.indexedDB) {
  const database = await openChatDatabase(indexedDBApi);
  const transaction = database.transaction(CHAT_STORE_NAME, 'readwrite');
  const store = transaction.objectStore(CHAT_STORE_NAME);
  for (const chat of chatList) store.put(storedChat(chat));
  await transactionDone(transaction);
}

export async function loadOrSeedChats(createSeedChats, indexedDBApi = globalThis.indexedDB) {
  const existing = await loadChats(indexedDBApi);
  const demos = existing.filter(chat => chat.demo === true);
  if (existing.length && (demos.length === 0 || (demos.length === 1 && demos[0].id === CANONICAL_DEMO_ID))) return existing;
  const [canonicalDemo] = createSeedChats();
  if (!canonicalDemo || canonicalDemo.demo !== true || canonicalDemo.id !== CANONICAL_DEMO_ID)
    throw new Error('Canonical demo seed is invalid');
  if (!existing.length) {
    await saveChat(canonicalDemo, indexedDBApi);
    return loadChats(indexedDBApi);
  }
  const database = await openChatDatabase(indexedDBApi);
  const transaction = database.transaction(CHAT_STORE_NAME, 'readwrite');
  const store = transaction.objectStore(CHAT_STORE_NAME);
  for (const demo of demos) store.delete(demo.id);
  store.put(storedChat(canonicalDemo));
  await transactionDone(transaction);
  return loadChats(indexedDBApi);
}

export async function deleteChat(chatId, indexedDBApi = globalThis.indexedDB) {
  const database = await openChatDatabase(indexedDBApi);
  const transaction = database.transaction([CHAT_STORE_NAME, STORY_MEMORY_STORE_NAME, ASSET_STORE_NAME], 'readwrite');
  transaction.objectStore(CHAT_STORE_NAME).delete(chatId);
  const assets = transaction.objectStore(ASSET_STORE_NAME), prefixes = [imageAssetPrefix(chatId), fileAssetPrefix(chatId)];
  const owned = assets.openKeyCursor();
  owned.addEventListener('success', () => {
    const item = owned.result;
    if (!item) return;
    const id = String(item.primaryKey), prefix = prefixes.find(start => id.startsWith(start));
    if (prefix && !id.slice(prefix.length).includes(':')) assets.delete(item.primaryKey);
    item.continue();
  });
  const memoryStore = transaction.objectStore(STORY_MEMORY_STORE_NAME);
  const cursor = memoryStore.index('chatId').openCursor(String(chatId));
  cursor.addEventListener('success', () => {
    const item = cursor.result;
    if (!item) return;
    item.delete();
    item.continue();
  });
  await transactionDone(transaction);
}

function storedStoryMemory(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || snapshot.schemaVersion !== STORY_MEMORY_SCHEMA_VERSION
    || typeof snapshot.id !== 'string' || !snapshot.id || snapshot.id.length > 256
    || typeof snapshot.chatId !== 'string' || !snapshot.chatId || snapshot.chatId.length > 256
    || typeof snapshot.anchorId !== 'string' || !snapshot.anchorId || snapshot.anchorId.length > 256
    || !Number.isFinite(Date.parse(snapshot.createdAt)) || !Number.isFinite(Date.parse(snapshot.updatedAt))) {
    throw new Error('Invalid story memory snapshot');
  }
  return {
    id: snapshot.id, chatId: snapshot.chatId, anchorId: snapshot.anchorId,
    schemaVersion: STORY_MEMORY_SCHEMA_VERSION,
    createdAt: new Date(snapshot.createdAt).toISOString(),
    updatedAt: new Date(snapshot.updatedAt).toISOString(),
    memory: validateStoryMemory(snapshot.memory),
  };
}

export async function loadStoryMemories(chatId = null, indexedDBApi = globalThis.indexedDB) {
  const database = await openChatDatabase(indexedDBApi);
  const transaction = database.transaction(STORY_MEMORY_STORE_NAME, 'readonly');
  const store = transaction.objectStore(STORY_MEMORY_STORE_NAME);
  const records = await requestResult(chatId == null ? store.getAll() : store.index('chatId').getAll(String(chatId)));
  await transactionDone(transaction);
  return records.map(storedStoryMemory).sort((left, right) => left.updatedAt.localeCompare(right.updatedAt));
}

export async function replaceStoryMemorySnapshot(snapshot, indexedDBApi = globalThis.indexedDB) {
  const record = storedStoryMemory(snapshot);
  const database = await openChatDatabase(indexedDBApi);
  const transaction = database.transaction(STORY_MEMORY_STORE_NAME, 'readwrite');
  const store = transaction.objectStore(STORY_MEMORY_STORE_NAME);
  const lookup = store.index('anchorId').getAll(record.anchorId);
  const done = transactionDone(transaction);
  // Queue every write synchronously from the IDB success event. Safari may auto-commit
  // a readwrite transaction before an async continuation resumes.
  const writesQueued = new Promise((resolve, reject) => {
    lookup.addEventListener('success', () => {
      try {
        for (const item of lookup.result) if (item.chatId === record.chatId) store.delete(item.id);
        store.put(record);
        resolve();
      } catch (error) { reject(error); }
    }, { once: true });
    lookup.addEventListener('error', () => reject(lookup.error || new Error('IndexedDB request failed')), { once: true });
  });
  await Promise.all([writesQueued, done]);
  return record;
}

export async function deleteStoryMemoriesByAnchors(chatId, anchorIds, indexedDBApi = globalThis.indexedDB) {
  const ids = new Set(anchorIds || []);
  if (!ids.size) return;
  const database = await openChatDatabase(indexedDBApi);
  const transaction = database.transaction(STORY_MEMORY_STORE_NAME, 'readwrite');
  const store = transaction.objectStore(STORY_MEMORY_STORE_NAME);
  const records = await requestResult(store.index('chatId').getAll(String(chatId)));
  for (const item of records) if (ids.has(item.anchorId)) store.delete(item.id);
  await transactionDone(transaction);
}

export async function deleteStoryMemoriesForChat(chatId, indexedDBApi = globalThis.indexedDB) {
  const database = await openChatDatabase(indexedDBApi);
  const transaction = database.transaction(STORY_MEMORY_STORE_NAME, 'readwrite');
  const store = transaction.objectStore(STORY_MEMORY_STORE_NAME);
  const records = await requestResult(store.index('chatId').getAll(String(chatId)));
  for (const item of records) store.delete(item.id);
  await transactionDone(transaction);
}

function storedStyleReference(reference) {
  const requiredIds = ['id', 'sourceChatId', 'sourceAssistantTurnId', 'sourceVariantId'];
  if (!reference || typeof reference !== 'object' || Array.isArray(reference)
    || requiredIds.some(key => typeof reference[key] !== 'string' || !reference[key] || reference[key].length > 256)
    || typeof reference.content !== 'string' || !reference.content.trim() || reference.content.length > 50000
    || !isPersistableModelId(reference.sourceModel)
    || !Number.isFinite(Date.parse(reference.createdAt))) {
    throw new Error('Invalid style reference');
  }
  return {
    id: reference.id,
    content: reference.content.trim(),
    createdAt: new Date(reference.createdAt).toISOString(),
    sourceModel: reference.sourceModel,
    sourceChatId: reference.sourceChatId,
    sourceAssistantTurnId: reference.sourceAssistantTurnId,
    sourceVariantId: reference.sourceVariantId,
  };
}

export async function loadStyleReferences(indexedDBApi = globalThis.indexedDB) {
  const database = await openChatDatabase(indexedDBApi);
  const transaction = database.transaction(STYLE_REFERENCE_STORE_NAME, 'readonly');
  const records = await requestResult(transaction.objectStore(STYLE_REFERENCE_STORE_NAME).getAll());
  await transactionDone(transaction);
  return records.map(storedStyleReference).sort((left, right) => left.createdAt.localeCompare(right.createdAt));
}

export async function saveStyleReference(reference, indexedDBApi = globalThis.indexedDB) {
  const record = storedStyleReference(reference);
  const database = await openChatDatabase(indexedDBApi);
  const transaction = database.transaction(STYLE_REFERENCE_STORE_NAME, 'readwrite');
  const store = transaction.objectStore(STYLE_REFERENCE_STORE_NAME);
  const duplicate = await requestResult(store.index('sourceVariantId').get(record.sourceVariantId));
  if (duplicate) {
    await transactionDone(transaction);
    return { status: 'duplicate', reference: storedStyleReference(duplicate) };
  }
  const count = await requestResult(store.count());
  if (count >= 5) {
    await transactionDone(transaction);
    return { status: 'limit', reference: null };
  }
  store.add(record);
  await transactionDone(transaction);
  return { status: 'saved', reference: record };
}

export async function deleteStyleReference(referenceId, indexedDBApi = globalThis.indexedDB) {
  const database = await openChatDatabase(indexedDBApi);
  const transaction = database.transaction(STYLE_REFERENCE_STORE_NAME, 'readwrite');
  transaction.objectStore(STYLE_REFERENCE_STORE_NAME).delete(String(referenceId));
  await transactionDone(transaction);
}

export async function loadWallpaperAsset(indexedDBApi = globalThis.indexedDB) {
  const database = await openChatDatabase(indexedDBApi);
  const transaction = database.transaction(ASSET_STORE_NAME, 'readonly');
  const record = await requestResult(transaction.objectStore(ASSET_STORE_NAME).get(WALLPAPER_ASSET_ID));
  await transactionDone(transaction);
  return record || null;
}

export async function saveWallpaperAsset(file, indexedDBApi = globalThis.indexedDB) {
  const record = {
    id: WALLPAPER_ASSET_ID,
    blob: file,
    name: typeof file.name === 'string' && file.name ? file.name : 'Wallpaper',
    type: file.type,
    size: file.size,
    updatedAt: new Date().toISOString(),
  };
  const database = await openChatDatabase(indexedDBApi);
  const transaction = database.transaction(ASSET_STORE_NAME, 'readwrite');
  transaction.objectStore(ASSET_STORE_NAME).put(record);
  await transactionDone(transaction);
  return record;
}

export async function deleteWallpaperAsset(indexedDBApi = globalThis.indexedDB) {
  const database = await openChatDatabase(indexedDBApi);
  const transaction = database.transaction(ASSET_STORE_NAME, 'readwrite');
  transaction.objectStore(ASSET_STORE_NAME).delete(WALLPAPER_ASSET_ID);
  await transactionDone(transaction);
}

// Pictures share the assets store with the wallpaper, so the database stays at version 4
// and an older build can still open it. Raw bytes are stored because Safari can lose saved Blobs.
function storedChatAsset(record) {
  if (!validAsset(record?.id, record.type) || !record.data?.byteLength) throw new Error('Invalid asset');
  return { id: record.id, type: record.type, data: record.data, createdAt: record.createdAt || new Date().toISOString() };
}

/** Pictures and files of chats. The wallpaper lives in the same store under its own id. */
export async function saveChatAssets(assets, indexedDBApi = globalThis.indexedDB) {
  const records = assets.map(storedChatAsset);
  const database = await openChatDatabase(indexedDBApi);
  const transaction = database.transaction(ASSET_STORE_NAME, 'readwrite');
  for (const record of records) transaction.objectStore(ASSET_STORE_NAME).put(record);
  await transactionDone(transaction);
}

export async function loadChatAsset(id, indexedDBApi = globalThis.indexedDB) {
  if (!validImageId(id) && !validFileId(id)) return null;
  const database = await openChatDatabase(indexedDBApi);
  const transaction = database.transaction(ASSET_STORE_NAME, 'readonly');
  const record = await requestResult(transaction.objectStore(ASSET_STORE_NAME).get(id));
  await transactionDone(transaction);
  return record || null;
}

export async function closeChatDatabase() {
  if (!sharedDatabase) return;
  const database = await sharedDatabase;
  database.close();
  sharedDatabase = undefined;
}
