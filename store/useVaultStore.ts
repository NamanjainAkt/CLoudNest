// store/useVaultStore.ts
import { create } from 'zustand';
import { FileRecord, FolderRecord, UploadQueueItem, StorageBreakdown, TelegramSession } from '../services/types/models';
import { FileDao, FolderDao, getDb, UploadQueueDao, clearAllVaultData } from '../services/db/dbClient';
import { MTProtoClient } from '../services/telegram/mtprotoClient';
import { SecureStorageService } from '../services/crypto/secureStore';
import { BackgroundSync } from '../services/sync/backgroundSync';
import * as FileSystem from 'expo-file-system/legacy';
import { InteractionManager } from 'react-native';

const lastQueueDbPersistAt = new Map<string, number>();

interface VaultState {
  isInitialized: boolean;
  isSyncing: boolean;
  session: TelegramSession | null;
  storageStats: StorageBreakdown;
  recentFiles: FileRecord[];
  folders: FolderRecord[];
  trashFiles: FileRecord[];
  uploadQueue: UploadQueueItem[];
  currentFolderId: string | null;

  // Actions
  initialize: () => Promise<void>;
  syncWithTelegramCloud: () => Promise<number>;
  setSession: (session: TelegramSession | null) => void;
  loadVaultData: () => Promise<void>;
  setCurrentFolderId: (folderId: string | null) => void;
  toggleFavorite: (fileId: string) => Promise<void>;
  moveToTrash: (fileId: string) => Promise<void>;
  restoreFromTrash: (fileId: string) => Promise<void>;
  deletePermanently: (fileId: string) => Promise<void>;
  emptyTrash: () => Promise<void>;
  createFolder: (name: string, parentId?: string | null) => Promise<string>;
  renameFolder: (folderId: string, newName: string) => Promise<void>;
  deleteFolder: (folderId: string) => Promise<void>;
  renameFile: (fileId: string, newName: string) => Promise<void>;
  moveFile: (fileId: string, targetFolderId: string | null) => Promise<void>;
  addUploadQueueItem: (item: Omit<UploadQueueItem, 'id' | 'status' | 'progress' | 'currentChunk' | 'speed' | 'retryCount' | 'createdAt' | 'updatedAt'>) => Promise<void>;
  addUploadQueueItems: (items: Omit<UploadQueueItem, 'id' | 'status' | 'progress' | 'currentChunk' | 'speed' | 'retryCount' | 'createdAt' | 'updatedAt'>[]) => Promise<void>;
  updateQueueItemProgress: (id: string, progress: number, currentChunk: number, speed: string, totalChunks?: number, eta?: string, telegramFileId?: string, completedParts?: string) => void;
  updateQueueItemResumeState: (id: string, telegramFileId: string, completedParts: string) => void;
  markQueueItemComplete: (id: string, newFile: Omit<FileRecord, 'createdAt' | 'updatedAt'>) => Promise<void>;
  markQueueItemPendingRetry: (id: string, error: string) => void;
  markQueueItemFailed: (id: string, error: string) => void;
  cancelQueueItem: (id: string) => void;
  pauseQueueItem: (id: string) => void;
  resumeQueueItem: (id: string) => void;
  pauseAllUploads: () => void;
  signOut: () => Promise<void>;
}

export const useVaultStore = create<VaultState>((set, get) => ({
  isInitialized: false,
  isSyncing: false,
  session: null,
  storageStats: {
    totalUsedBytes: 0,
    mediaBytes: 0,
    docsBytes: 0,
    archivesBytes: 0,
    audioBytes: 0,
    otherBytes: 0,
    totalFiles: 0,
    totalFolders: 0,
  },
  recentFiles: [],
  folders: [],
  trashFiles: [],
  uploadQueue: [],
  currentFolderId: null,

  initialize: async () => {
    try {
      await getDb();
      const existingSession = await MTProtoClient.init();
      if (existingSession) {
        set({ session: existingSession });
      }
      await get().loadVaultData();
      const dbQueue = await UploadQueueDao.getAll();
      const queue = dbQueue.map(item => {
        if (item.status === 'uploading') {
          UploadQueueDao.update(item.id, { status: 'paused', speed: '0 MB/s', updatedAt: Date.now() }).catch(() => {});
          return { ...item, status: 'paused' as const, speed: '0 MB/s' };
        }
        return item;
      });
      set({ isInitialized: true, uploadQueue: queue });

      if (existingSession) {
        const triggerSync = () => {
          get().syncWithTelegramCloud().catch((err) => {
            console.warn('Background sync error on init:', err);
          });
        };
        if (InteractionManager?.runAfterInteractions) {
          InteractionManager.runAfterInteractions(triggerSync);
        } else {
          setTimeout(triggerSync, 0);
        }
      }
    } catch (err) {
      console.error('VaultStore init error:', err);
      set({ isInitialized: true });
    }
  },

  syncWithTelegramCloud: async () => {
    set({ isSyncing: true });
    try {
      const channelId = get().session?.channelId;
      const remoteFiles = await MTProtoClient.syncFilesFromChannel(channelId);
      const count = await FileDao.syncRemoteFiles(remoteFiles);
      await MTProtoClient.commitSyncWatermarks();
      await get().loadVaultData();
      return count;
    } catch (err) {
      console.error('syncWithTelegramCloud error:', err);
      throw err;
    } finally {
      set({ isSyncing: false });
    }
  },

  setSession: (session) => {
    set({ session });
  },

  setCurrentFolderId: (currentFolderId) => {
    set({ currentFolderId });
  },

  loadVaultData: async () => {
    try {
      const [recentFiles, folders, trashFiles, stats] = await Promise.all([
        FileDao.getRecentFiles(15),
        FolderDao.getAllFolders(),
        FileDao.getTrashFiles(),
        FileDao.getStorageStats(),
      ]);

      set({
        recentFiles,
        folders,
        trashFiles,
        storageStats: stats,
      });
    } catch (err) {
      console.error('Error loading vault data:', err);
    }
  },

  toggleFavorite: async (fileId: string) => {
    await FileDao.toggleFavorite(fileId);
    await get().loadVaultData();
  },

  moveToTrash: async (fileId: string) => {
    await FileDao.moveToTrash(fileId);
    await get().loadVaultData();
  },

  restoreFromTrash: async (fileId: string) => {
    await FileDao.restoreFromTrash(fileId);
    await get().loadVaultData();
  },

  deletePermanently: async (fileId: string) => {
    try {
      const file = await FileDao.getFileById(fileId);
      if (file) {
        if (file.telegramMessageId) {
          await MTProtoClient.deleteMessage(file.telegramChannelId, file.telegramMessageId);
        }
        if (file.localCachePath) {
          await FileSystem.deleteAsync(file.localCachePath, { idempotent: true });
        }
      }
    } catch (err) {
      console.warn('Failed to delete file from Telegram or cache:', err);
    }
    await FileDao.deletePermanently(fileId);
    await get().loadVaultData();
  },

  emptyTrash: async () => {
    try {
      const trash = await FileDao.getTrashFiles();
      for (const file of trash) {
        if (file.telegramMessageId) {
          await MTProtoClient.deleteMessage(file.telegramChannelId, file.telegramMessageId);
        }
        if (file.localCachePath) {
          await FileSystem.deleteAsync(file.localCachePath, { idempotent: true });
        }
      }
    } catch (err) {
      console.warn('Failed to empty trash from Telegram or cache:', err);
    }
    await FileDao.emptyTrash();
    await get().loadVaultData();
  },

  createFolder: async (name: string, parentId?: string | null) => {
    const id = await FolderDao.createFolder(name, parentId || null);
    await get().loadVaultData();
    return id;
  },

  renameFolder: async (folderId: string, newName: string) => {
    await FolderDao.renameFolder(folderId, newName);
    await get().loadVaultData();
  },

  deleteFolder: async (folderId: string) => {
    await FolderDao.deleteFolder(folderId);
    await get().loadVaultData();
  },

  renameFile: async (fileId: string, newName: string) => {
    await FileDao.renameFile(fileId, newName);
    await get().loadVaultData();
  },

  moveFile: async (fileId: string, targetFolderId: string | null) => {
    await FileDao.moveFile(fileId, targetFolderId);
    await get().loadVaultData();
  },

  addUploadQueueItem: async (item) => {
    const newItem: UploadQueueItem = {
      ...item,
      id: `queue_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      status: 'pending',
      progress: 0.0,
      currentChunk: 0,
      speed: '0 MB/s',
      retryCount: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    await UploadQueueDao.insert(newItem);
    set((state) => ({ uploadQueue: [newItem, ...state.uploadQueue] }));
    setTimeout(() => {
      BackgroundSync.processNextPendingUpload();
    }, 0);
  },

  addUploadQueueItems: async (items) => {
    const newItems: UploadQueueItem[] = items.map((item, index) => ({
      ...item,
      id: `queue_${Date.now()}_${Math.random().toString(36).slice(2, 7)}_${index}`,
      status: 'pending',
      progress: 0.0,
      currentChunk: 0,
      speed: '0 MB/s',
      retryCount: 0,
      createdAt: Date.now() + index,
      updatedAt: Date.now() + index,
    }));
    await Promise.all(newItems.map((newItem) => UploadQueueDao.insert(newItem)));
    set((state) => ({ uploadQueue: [...newItems, ...state.uploadQueue] }));
    setTimeout(() => {
      BackgroundSync.processNextPendingUpload();
    }, 0);
  },

  updateQueueItemProgress: (id, progress, currentChunk, speed, totalChunks, eta, telegramFileId, completedParts) => {
    const item = get().uploadQueue.find(i => i.id === id);
    if (!item) return;
    const now = Date.now();
    const prevPersist = lastQueueDbPersistAt.get(id) || 0;
    const shouldUpdateDb = progress >= 1.0 || (now - prevPersist >= 5000);
    const updatedFields: Partial<UploadQueueItem> = {
      status: item.status === 'paused' ? 'paused' : 'uploading',
      progress,
      currentChunk,
      speed,
      eta: eta !== undefined ? eta : item.eta,
      totalChunks: totalChunks !== undefined ? totalChunks : item.totalChunks,
      ...(telegramFileId !== undefined ? { telegramFileId } : {}),
      ...(completedParts !== undefined ? { completedParts } : {}),
      updatedAt: now,
    };
    
    if (shouldUpdateDb) {
      lastQueueDbPersistAt.set(id, now);
      UploadQueueDao.update(id, updatedFields).catch(err => console.error(err));
    }

    set((state) => ({
      uploadQueue: state.uploadQueue.map((i) => i.id === id ? { ...i, ...updatedFields } : i),
    }));
  },

  updateQueueItemResumeState: (id, telegramFileId, completedParts) => {
    const fields = { telegramFileId, completedParts, updatedAt: Date.now() };
    UploadQueueDao.update(id, fields).catch(() => {});
    set((state) => ({
      uploadQueue: state.uploadQueue.map((i) => i.id === id ? { ...i, ...fields } : i),
    }));
  },

  markQueueItemComplete: async (id, newFile) => {
    if (!get().uploadQueue.some((item) => item.id === id)) {
      return;
    }
    lastQueueDbPersistAt.delete(id);
    await FileDao.insertFile(newFile);
    await UploadQueueDao.delete(id);
    set((state) => ({
      uploadQueue: state.uploadQueue.map((item) =>
        item.id === id
          ? { ...item, status: 'completed', progress: 1.0, speed: '0 MB/s', eta: undefined, updatedAt: Date.now() }
          : item
      ),
    }));
    await get().loadVaultData();
  },

  markQueueItemPendingRetry: (id, error) => {
    const current = get().uploadQueue.find((i) => i.id === id);
    const nextRetry = (current?.retryCount || 0) + 1;
    const fields = { status: 'pending' as const, retryCount: nextRetry, errorMessage: error, speed: '0 MB/s', eta: undefined, updatedAt: Date.now() };
    UploadQueueDao.update(id, fields).catch(() => {});
    set((state) => ({
      uploadQueue: state.uploadQueue.map((item) =>
        item.id === id ? { ...item, ...fields } : item
      ),
    }));
  },

  markQueueItemFailed: (id, error) => {
    lastQueueDbPersistAt.delete(id);
    const fields = { status: 'failed' as const, errorMessage: error, speed: '0 MB/s', eta: undefined, updatedAt: Date.now() };
    UploadQueueDao.update(id, fields).catch(() => {});
    set((state) => ({
      uploadQueue: state.uploadQueue.map((item) =>
        item.id === id ? { ...item, ...fields } : item
      ),
    }));
  },

  cancelQueueItem: (id) => {
    lastQueueDbPersistAt.delete(id);
    UploadQueueDao.delete(id).catch(() => {});
    set((state) => ({
      uploadQueue: state.uploadQueue.filter((item) => item.id !== id),
    }));
  },

  pauseQueueItem: (id) => {
    const fields = { status: 'paused' as const, speed: '0 MB/s', eta: undefined, updatedAt: Date.now() };
    UploadQueueDao.update(id, fields).catch(() => {});
    set((state) => ({
      uploadQueue: state.uploadQueue.map((item) =>
        item.id === id ? { ...item, ...fields } : item
      ),
    }));
  },

  resumeQueueItem: (id) => {
    const fields = { status: 'pending' as const, errorMessage: null, speed: '0 MB/s', updatedAt: Date.now() };
    UploadQueueDao.update(id, fields).catch(() => {});
    set((state) => ({
      uploadQueue: state.uploadQueue.map((item) =>
        item.id === id ? { ...item, ...fields } : item
      ),
    }));
    setTimeout(() => {
      BackgroundSync.processNextPendingUpload();
    }, 0);
  },

  pauseAllUploads: () => {
    set((state) => {
      const newQueue = state.uploadQueue.map((item) => {
        if (item.status === 'uploading' || item.status === 'pending') {
          const fields = { status: 'paused' as const, speed: '0 MB/s', updatedAt: Date.now() };
          UploadQueueDao.update(item.id, fields).catch(() => {});
          return { ...item, ...fields };
        }
        return item;
      });
      return { uploadQueue: newQueue };
    });
  },

  signOut: async () => {
    await MTProtoClient.signOut();
    await clearAllVaultData();
    set({
      session: null,
      recentFiles: [],
      folders: [],
      trashFiles: [],
      uploadQueue: [],
      currentFolderId: null,
      storageStats: {
        totalUsedBytes: 0,
        mediaBytes: 0,
        docsBytes: 0,
        archivesBytes: 0,
        audioBytes: 0,
        otherBytes: 0,
        totalFiles: 0,
        totalFolders: 0,
      },
    });
  },
}));
