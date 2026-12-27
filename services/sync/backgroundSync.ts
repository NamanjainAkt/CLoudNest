// services/sync/backgroundSync.ts
import * as FileSystem from 'expo-file-system/legacy';
import { useVaultStore } from '../../store/useVaultStore';
import { MTProtoClient } from '../telegram/mtprotoClient';
import { parsePartRanges, serializePartRanges } from '../telegram/gramjsClient';
import { SecureStorageService } from '../crypto/secureStore';
import { UploadQueueItem } from '../types/models';

class BackgroundSyncManager {
  private activeUploadIds = new Set<string>();
  private syncInterval: any = null;

  /**
   * Start periodic queue checker
   */
  startQueueWatcher(intervalMs: number = 3000): void {
    if (this.syncInterval) return;

    this.syncInterval = setInterval(() => {
      this.processNextPendingUpload();
    }, intervalMs);
  }

  /**
   * Stop periodic queue checker
   */
  stopQueueWatcher(): void {
    if (this.syncInterval) {
      clearInterval(this.syncInterval);
      this.syncInterval = null;
    }
  }

  /**
   * Adaptive concurrency limit based on file sizes currently in active/pending queue:
   * - Files > 500 MB: 1 simultaneous file
   * - Files 10 - 500 MB: 2 simultaneous files
   * - Files < 10 MB: up to 6 simultaneous files
   */
  getAdaptiveConcurrencyLimit(): number {
    const store = useVaultStore.getState();
    const queue = store.uploadQueue;
    const activeOrPending = queue.filter(
      (item) => item.status === 'uploading' || item.status === 'pending'
    );

    if (activeOrPending.length === 0) return 6;

    const hasLarge = activeOrPending.some((item) => item.fileSize > 500 * 1024 * 1024);
    if (hasLarge) return 1;

    const hasMedium = activeOrPending.some((item) => item.fileSize >= 10 * 1024 * 1024);
    if (hasMedium) return 2;

    return 6;
  }

  getAdaptiveFileLimit(): number {
    return this.getAdaptiveConcurrencyLimit();
  }

  /**
   * Process pending items in upload queue concurrently with adaptive scheduling
   */
  async processNextPendingUpload(): Promise<boolean> {
    let startedAny = false;
    const maxFiles = this.getAdaptiveConcurrencyLimit();

    while (this.activeUploadIds.size < maxFiles) {
      const store = useVaultStore.getState();
      const queue = store.uploadQueue;
      const nextItem = queue.find(
        (item) =>
          (item.status === 'uploading' || item.status === 'pending') &&
          !this.activeUploadIds.has(item.id)
      );

      if (!nextItem) break;

      this.activeUploadIds.add(nextItem.id);
      startedAny = true;

      // Launch upload asynchronously so parallel slots can run concurrently
      this.executeUpload(nextItem).finally(() => {
        this.activeUploadIds.delete(nextItem.id);
        // When upload finishes or fails or aborts, immediately check for the next pending item
        this.processNextPendingUpload();
      });
    }

    return startedAny;
  }

  private async executeUpload(nextItem: UploadQueueItem): Promise<void> {
    const store = useVaultStore.getState();

    try {
      const masterKey = (await SecureStorageService.getMasterKey()) || 'unencrypted';

      // Check Telegram session
      const session = store.session || MTProtoClient.getSession();
      if (!session) {
        throw new Error('Telegram session not active. Please sign in to sync.');
      }

      // 1. Get exact file size
      let actualSize = nextItem.fileSize;
      try {
        const fileInfo = await FileSystem.getInfoAsync(nextItem.filePath);
        if (fileInfo.exists && typeof fileInfo.size === 'number' && fileInfo.size > 0) {
          actualSize = fileInfo.size;
        }
      } catch {}

      const totalParts = Math.max(1, Math.ceil(actualSize / (512 * 1024)));
      const completedSet = parsePartRanges(nextItem.completedParts);
      let activeFileIdHex = nextItem.telegramFileId || '';
      let partsSinceLastPersist = 0;

      // 2. Stream chunked upload directly to Telegram MTProto
      const initialProgress = completedSet.size > 0 ? Math.min(0.99, completedSet.size / totalParts) : 0.0;
      store.updateQueueItemProgress(
        nextItem.id,
        initialProgress,
        completedSet.size,
        '0 MB/s',
        totalParts,
        'Calculating...'
      );

      let lastProgressDispatchTime = 0;

      try {
        const uploadRes = await MTProtoClient.uploadFileStreaming(
          nextItem.filePath,
          nextItem.fileName,
          actualSize,
          masterKey || '',
          (progress, currentPart, total, speedText, eta) => {
            const now = Date.now();
            // Throttle store updates to once per 400ms unless complete (progress >= 1.0)
            if (progress >= 1.0 || now - lastProgressDispatchTime >= 400) {
              lastProgressDispatchTime = now;
              const serialized = completedSet.size > 0 ? serializePartRanges(completedSet) : undefined;
              store.updateQueueItemProgress(
                nextItem.id,
                progress,
                currentPart,
                speedText || '0 MB/s',
                total,
                eta,
                activeFileIdHex || undefined,
                serialized
              );
            }
          },
          () => {
            const item = useVaultStore.getState().uploadQueue.find((i) => i.id === nextItem.id);
            return !item || item.status === 'paused';
          },
          nextItem.mimeType,
          undefined,
          0,
          {
            existingFileIdHex: nextItem.telegramFileId,
            completedParts: completedSet,
            onChunkUploaded: (fileIdHex, partIndex) => {
              activeFileIdHex = fileIdHex;
              completedSet.add(partIndex);
              partsSinceLastPersist++;
              if (partsSinceLastPersist >= 8) {
                partsSinceLastPersist = 0;
                store.updateQueueItemResumeState(
                  nextItem.id,
                  activeFileIdHex,
                  serializePartRanges(completedSet)
                );
              }
            },
          }
        );

        // Verify item wasn't paused or cancelled before final DB commit
        const finalItem = useVaultStore.getState().uploadQueue.find((i) => i.id === nextItem.id);
        if (!finalItem || finalItem.status === 'paused') {
          if (activeFileIdHex && completedSet.size > 0) {
            store.updateQueueItemResumeState(nextItem.id, activeFileIdHex, serializePartRanges(completedSet));
          }
          return;
        }

        // 3. Mark Complete in local SQLite Virtual File System
        const ext = nextItem.fileName.split('.').pop() || 'bin';
        const fileId = uploadRes.messageId
          ? `file_tg_${uploadRes.channelId}_${uploadRes.messageId}`
          : `file_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;

        await store.markQueueItemComplete(nextItem.id, {
          id: fileId,
          folderId: nextItem.targetFolderId,
          name: nextItem.fileName,
          size: actualSize || nextItem.fileSize,
          mimeType: nextItem.mimeType,
          extension: ext,
          telegramMessageId: uploadRes.messageId > 0 ? uploadRes.messageId : null,
          telegramChannelId: uploadRes.channelId,
          isEncrypted: false,
          encryptionIv: '',
          sha256Hash: uploadRes.sha256Hash || '',
          localCachePath: nextItem.filePath,
          isFavorite: false,
          isDeleted: false,
        });
      } catch (uploadErr) {
        if (activeFileIdHex && completedSet.size > 0) {
          store.updateQueueItemResumeState(nextItem.id, activeFileIdHex, serializePartRanges(completedSet));
        }
        throw uploadErr;
      }
    } catch (err: any) {
      const currentItem = useVaultStore.getState().uploadQueue.find((i) => i.id === nextItem.id);
      if (!currentItem) {
        // Item was cancelled/removed from queue
        return;
      }

      if (currentItem.status === 'paused' || err?.message === 'UPLOAD_ABORTED') {
        // Only auto-pause if the item is still in 'uploading' state (i.e. not already paused and not resumed to 'pending')
        if (currentItem.status === 'uploading') {
          store.pauseQueueItem(nextItem.id);
        }
        return;
      }

      const errMsg = err?.message || 'Sync failed';
      const isTransientOffline =
        errMsg.includes('timed out') ||
        errMsg.includes('Not connected') ||
        errMsg.includes('network') ||
        errMsg.includes('FLOOD_WAIT');
      if (isTransientOffline && nextItem.retryCount < 3) {
        console.warn(`[BackgroundSync] Transient error for ${nextItem.fileName}, keeping pending:`, errMsg);
        store.markQueueItemPendingRetry(nextItem.id, errMsg);
        return;
      }

      console.warn(`[BackgroundSync] Upload failed for ${nextItem.fileName}:`, err);
      store.markQueueItemFailed(nextItem.id, errMsg);
    }
  }

  handleAppStateChange(nextState: string): void {
    if (nextState === 'active') {
      const store = useVaultStore.getState();
      const hasPending = store.uploadQueue.some(
        (item) => item.status === 'uploading' || item.status === 'pending'
      );
      if (hasPending) {
        setTimeout(() => {
          this.processNextPendingUpload();
        }, 500);
      }
    }
  }

  isBusy(): boolean {
    return this.activeUploadIds.size > 0;
  }

  getActiveCount(): number {
    return this.activeUploadIds.size;
  }
}

export const BackgroundSync = new BackgroundSyncManager();
