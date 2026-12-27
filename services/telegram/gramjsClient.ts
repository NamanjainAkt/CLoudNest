// services/telegram/gramjsClient.ts
// Pure TypeScript MTProto client for CloudNest using GramJS with WSS transport
import './polyfill';
import { Buffer } from 'buffer';
import crypto from 'crypto-browserify';
import { TelegramClient, Api } from 'telegram';
import { StringSession } from 'telegram/sessions';
import { readBigIntFromBuffer, generateRandomBytes } from 'telegram/Helpers';
import * as FileSystem from 'expo-file-system/legacy';
import ReactNativeBlobUtil from 'react-native-blob-util';
import { MTProtoSender } from 'telegram/network';
import { SecureStorageService } from '../crypto/secureStore';
import {
  AuthSendCodeResponse,
  TelegramUser,
  MTProtoUploadResult,
} from './types';
import { TelegramSession, FileRecord } from '../types/models';

export function formatUploadSpeed(bytesPerSec: number): string {
  if (!bytesPerSec || bytesPerSec <= 0 || !isFinite(bytesPerSec)) {
    return '0 MB/s';
  }
  if (bytesPerSec >= 1024 * 1024) {
    return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`;
  }
  if (bytesPerSec >= 1024) {
    return `${Math.round(bytesPerSec / 1024)} KB/s`;
  }
  return `${Math.round(bytesPerSec)} B/s`;
}

export function formatEta(etaSec: number): string {
  if (!etaSec || etaSec <= 0 || !isFinite(etaSec)) {
    return '';
  }
  if (etaSec < 10) return '< 10s';
  if (etaSec < 60) return `${etaSec}s`;
  if (etaSec < 3600) {
    const mins = Math.floor(etaSec / 60);
    const secs = etaSec % 60;
    return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  }
  const hours = Math.floor(etaSec / 3600);
  const mins = Math.floor((etaSec % 3600) / 60);
  return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
}

export function formatUploadEta(remainingBytes: number, bytesPerSec: number): string {
  if (!bytesPerSec || bytesPerSec <= 0 || !isFinite(bytesPerSec) || remainingBytes <= 0) {
    return '';
  }
  const seconds = Math.round(remainingBytes / bytesPerSec);
  return formatEta(seconds);
}

export function getAdaptiveWorkerCount(fileSize: number): number {
  if (fileSize > 200 * 1024 * 1024) {
    // Large files (> 200 MB): 8 chunk workers
    return 8;
  }
  // Standard files: 4 chunk workers for true parallelism
  return 4;
}

export function serializePartRanges(parts: Set<number>): string {
  if (parts.size === 0) return '';
  const sorted = Array.from(parts).sort((a, b) => a - b);
  const ranges: string[] = [];
  let start = sorted[0]!;
  let prev = sorted[0]!;
  for (let i = 1; i < sorted.length; i++) {
    const curr = sorted[i]!;
    if (curr === prev + 1) {
      prev = curr;
    } else {
      ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
      start = curr;
      prev = curr;
    }
  }
  ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
  return ranges.join(',');
}

export function parsePartRanges(raw?: string | null): Set<number> {
  const result = new Set<number>();
  if (!raw || !raw.trim()) return result;
  for (const token of raw.split(',')) {
    const trimmed = token.trim();
    if (!trimmed) continue;
    const dashIdx = trimmed.indexOf('-');
    if (dashIdx === -1) {
      const n = parseInt(trimmed, 10);
      if (!isNaN(n) && n >= 0) result.add(n);
    } else {
      const start = parseInt(trimmed.slice(0, dashIdx), 10);
      const end = parseInt(trimmed.slice(dashIdx + 1), 10);
      if (!isNaN(start) && !isNaN(end) && end >= start && end - start <= 100000) {
        for (let i = start; i <= end; i++) {
          result.add(i);
        }
      }
    }
  }
  return result;
}

export class MtprotoSenderPool {
  private client: TelegramClient;
  private dcId: number;
  private senders: MTProtoSender[] = [];
  private poolSize: number;
  private rrIndex = 0;
  private initPromise: Promise<void> | null = null;
  private keepAliveTimer: any = null;

  constructor(client: TelegramClient, dcId: number, poolSize = 4) {
    this.client = client;
    this.dcId = dcId;
    this.poolSize = poolSize;
  }

  async ensureReady(): Promise<void> {
    this.senders = this.senders.filter((s) => s.isConnected());
    if (this.senders.length > 0) return;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      const clientAny = this.client as any;
      if (typeof clientAny._createExportedSender !== 'function' || typeof clientAny._connectSender !== 'function') {
        return;
      }
      const targetDcId = clientAny.session?.dcId || this.dcId;
      const extraCount = Math.max(0, this.poolSize - 1);
      const results = await Promise.allSettled(
        Array.from({ length: extraCount }, async () => {
          const sender: MTProtoSender = clientAny._createExportedSender(targetDcId);
          await clientAny._connectSender(sender, targetDcId);
          return sender;
        })
      );

      for (const res of results) {
        if (res.status === 'fulfilled' && res.value && res.value.isConnected()) {
          this.senders.push(res.value);
        }
      }

      if (this.senders.length > 0 && !this.keepAliveTimer) {
        this.keepAliveTimer = setInterval(() => {
          for (const sender of this.senders) {
            if (sender.isConnected()) {
              Promise.resolve(sender.send(new Api.Ping({ pingId: BigInt(Date.now()) as any }))).catch(() => {});
            }
          }
        }, 20000);
        if (typeof this.keepAliveTimer?.unref === 'function') {
          this.keepAliveTimer.unref();
        }
      }
    })().finally(() => {
      this.initPromise = null;
    });

    return this.initPromise;
  }

  async send(request: any): Promise<any> {
    const connectedSenders = this.senders.filter((s) => s.isConnected());
    const totalSlots = connectedSenders.length + 1;
    const slot = this.rrIndex++ % totalSlots;

    if (slot === 0 || connectedSenders.length === 0) {
      return this.client.invoke(request);
    }

    const sender = connectedSenders[slot - 1];
    if (!sender) {
      return this.client.invoke(request);
    }
    try {
      return await sender.send(request);
    } catch (err: any) {
      const msg = err?.message || '';
      if (msg.includes('Not connected') || msg.includes('CONNECTION_NOT_INITED') || msg.includes('TIMEOUT')) {
        this.evictSender(sender);
        return this.client.invoke(request);
      }
      throw err;
    }
  }

  evictSender(sender: MTProtoSender): void {
    this.senders = this.senders.filter((s) => s !== sender);
    try {
      Promise.resolve(sender.disconnect()).catch(() => {});
    } catch {}
  }

  async sendWithTimeout(request: any, timeoutMs = 15000): Promise<any> {
    const connectedSenders = this.senders.filter((s) => s.isConnected());
    const totalSlots = connectedSenders.length + 1;
    const slot = this.rrIndex++ % totalSlots;

    if (slot === 0 || connectedSenders.length === 0) {
      let tid: any;
      try {
        return await Promise.race([
          this.client.invoke(request),
          new Promise((_, reject) => {
            tid = setTimeout(() => reject(new Error('SOCKET_TIMEOUT')), timeoutMs);
          }),
        ]);
      } finally {
        if (tid) clearTimeout(tid);
      }
    }

    const sender = connectedSenders[slot - 1]!;
    let tid: any;
    try {
      return await Promise.race([
        sender.send(request),
        new Promise((_, reject) => {
          tid = setTimeout(() => reject(new Error('SOCKET_TIMEOUT')), timeoutMs);
        }),
      ]);
    } catch (err: any) {
      const msg = err?.message || '';
      if (msg.includes('SOCKET_TIMEOUT') || msg.includes('Not connected') || msg.includes('CONNECTION_NOT_INITED')) {
        this.evictSender(sender);
      }
      throw err;
    } finally {
      if (tid) clearTimeout(tid);
    }
  }

  async invoke(request: any): Promise<any> {
    return this.send(request);
  }

  getPoolSize(): number {
    return this.poolSize;
  }

  getActiveSenderCount(): number {
    return 1 + this.senders.filter((s) => s.isConnected()).length;
  }

  async destroy(): Promise<void> {
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
    const toClose = this.senders;
    this.senders = [];
    await Promise.allSettled(toClose.map((s) => s.disconnect()));
  }
}

export async function readBinaryBlock(
  filePath: string,
  position: number,
  length: number
): Promise<Buffer> {
  // Direct seeked read: loads 4 MB slice directly into memory without temp file disk churn
  try {
    const base64Chunk = await FileSystem.readAsStringAsync(filePath, {
      encoding: FileSystem.EncodingType.Base64,
      position,
      length,
    });
    return Buffer.from(base64Chunk, 'base64');
  } catch (fsErr) {
    const cleanPath = filePath.replace(/^file:\/\//, '');
    if (
      ReactNativeBlobUtil &&
      ReactNativeBlobUtil.fs &&
      typeof ReactNativeBlobUtil.fs.slice === 'function' &&
      typeof ReactNativeBlobUtil.fs.readFile === 'function' &&
      ReactNativeBlobUtil.fs.dirs?.CacheDir
    ) {
      const tempPath = `${ReactNativeBlobUtil.fs.dirs.CacheDir}/_disk_blk_${Date.now()}_${position}.bin`;
      try {
        await ReactNativeBlobUtil.fs.slice(cleanPath, tempPath, position, position + length);
        const base64Data = await ReactNativeBlobUtil.fs.readFile(tempPath, 'base64');
        return Buffer.from(base64Data, 'base64');
      } finally {
        if (ReactNativeBlobUtil.fs.unlink) {
          ReactNativeBlobUtil.fs.unlink(tempPath).catch(() => {});
        }
      }
    }
    throw fsErr;
  }
}

class GramJSClientService {
  private client: TelegramClient | null = null;
  private stringSession: StringSession = new StringSession('');
  private apiId = Number(process.env.EXPO_PUBLIC_TELEGRAM_API_ID) || 36408941;
  private apiHash =
    process.env.EXPO_PUBLIC_TELEGRAM_API_HASH ||
    '902d6cd0485b8127cdcb635b24028ac4';
  private dcId = Number(process.env.EXPO_PUBLIC_TELEGRAM_DC_ID) || 4; // Frankfurt DC4
  private connected = false;
  private connectPromise: Promise<TelegramClient> | null = null;
  private currentSession: TelegramSession | null = null;
  private senderPool: MtprotoSenderPool | null = null;
  private pendingSyncWatermarks: Record<string, number> = {};

  async init(): Promise<TelegramSession | null> {
    try {
      const savedGramjsSession = await SecureStorageService.getGramjsSession();
      if (savedGramjsSession) {
        this.stringSession = new StringSession(savedGramjsSession);
      }

      const rawSession = await SecureStorageService.getTelegramSession();
      if (rawSession) {
        try {
          this.currentSession = JSON.parse(rawSession);
        } catch {}
      }

      // If user had an existing active session, connect in background without blocking app startup
      if (savedGramjsSession) {
        this.ensureConnected().catch((err) => {
          console.warn('[GramJS] Background reconnect warning:', err);
        });
      }

      return this.currentSession;
    } catch (err) {
      console.warn('[GramJS] Init error (graceful fallback):', err);
      return this.currentSession;
    }
  }

  private async ensureConnected(): Promise<TelegramClient> {
    if (this.client && this.connected && !(this.client as any).disconnected) {
      return this.client;
    }

    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.connectPromise = (async () => {
      try {
        if (this.client) {
          try {
            await this.client.disconnect();
          } catch {}
        }
        if (this.senderPool) {
          await this.senderPool.destroy().catch(() => {});
          this.senderPool = null;
        }
        this.connected = false;

        this.client = new TelegramClient(this.stringSession, this.apiId, this.apiHash, {
          useWSS: true,
          connectionRetries: 5,
          requestRetries: 3,
          autoReconnect: true,
        });

        let connectTimeoutId: any;
        try {
          await Promise.race([
            this.client.connect(),
            new Promise((_, reject) => {
              connectTimeoutId = setTimeout(() => reject(new Error('Telegram connection timed out')), 20000);
            }),
          ]);
        } finally {
          if (connectTimeoutId) clearTimeout(connectTimeoutId);
        }

        this.connected = true;

        // Initialize MTProto sender pool (4 parallel senders)
        this.senderPool = new MtprotoSenderPool(this.client, this.dcId, 4);
        this.senderPool.ensureReady().catch(() => {});

        // Route default GramJS getSender calls through the primary authenticated sender
        // so GramJS's internal 30s exported-sender timeout doesn't drop connections.
        (this.client as any).getSender = () => Promise.resolve((this.client as any)._sender);

        return this.client;
      } catch (err) {
        this.connected = false;
        console.warn('[GramJS] Connection warning:', err);
        throw err;
      }
    })().finally(() => {
      this.connectPromise = null;
    });

    return this.connectPromise;
  }

  async sendCode(phoneNumber: string): Promise<AuthSendCodeResponse> {
    const client = await this.ensureConnected();
    const cleanPhone = phoneNumber.replace(/[^\d+]/g, '');

    try {
      const res = await client.sendCode(
        {
          apiId: this.apiId,
          apiHash: this.apiHash,
        },
        cleanPhone
      );

      return {
        phoneCodeHash: res.phoneCodeHash,
        isRegistered: true,
        timeoutSeconds: 60,
      };
    } catch (err: any) {
      console.error('[GramJS] sendCode error:', err);
      const msg = err?.errorMessage || err?.message || 'Failed to send verification code';
      if (msg.includes('PHONE_NUMBER_INVALID')) {
        throw new Error('The phone number is invalid for Telegram. Please verify the country code and digits.');
      } else if (msg.includes('FLOOD_WAIT')) {
        throw new Error('Telegram rate limit reached (FLOOD_WAIT). Please wait before trying again.');
      }
      throw new Error(`Telegram error: ${msg}`);
    }
  }

  async signIn(
    phoneNumber: string,
    phoneCodeHash: string,
    phoneCode: string
  ): Promise<TelegramUser> {
    const client = await this.ensureConnected();
    const cleanPhone = phoneNumber.replace(/[^\d+]/g, '');

    try {
      const res = await client.invoke(
        new Api.auth.SignIn({
          phoneNumber: cleanPhone,
          phoneCodeHash,
          phoneCode: phoneCode.trim(),
        })
      );

      // Save persistent StringSession into SecureStore
      const savedSessionStr = client.session.save();
      if (typeof savedSessionStr === 'string' && savedSessionStr) {
        await SecureStorageService.saveGramjsSession(savedSessionStr);
      }

      let userId = 0;
      let firstName = 'Vault';
      let lastName = 'User';
      let username = '';

      if ('user' in res && res.user && typeof res.user === 'object') {
        const u = res.user as any;
        userId = Number(u.id) || Date.now();
        firstName = u.firstName || 'Vault';
        lastName = u.lastName || '';
        username = u.username ? `@${u.username}` : '';
      }

      const user: TelegramUser = {
        id: userId,
        firstName,
        lastName,
        username,
        phone: cleanPhone,
      };

      return user;
    } catch (err: any) {
      console.error('[GramJS] signIn error:', err);
      const msg = err?.errorMessage || err?.message || '';
      if (msg.includes('PHONE_CODE_INVALID')) {
        throw new Error('Incorrect verification code. Please check your Telegram app.');
      } else if (msg.includes('PHONE_CODE_EXPIRED')) {
        throw new Error('Verification code has expired. Please request a new code.');
      } else if (msg.includes('SESSION_PASSWORD_NEEDED')) {
        throw new Error('2FA Cloud Password required on this Telegram account.');
      }
      throw new Error(`Sign in failed: ${msg}`);
    }
  }

  async getCloudNestChannels(): Promise<any[]> {
    const client = await this.ensureConnected();
    const channels: any[] = [];
    try {
      const dialogs = await client.getDialogs({ limit: 100 });
      for (const d of dialogs) {
        const title = (d.title || d.name || (d.entity as any)?.title || '').toLowerCase();
        const isChan =
          d.isChannel ||
          (d.entity &&
            (d.entity instanceof Api.Channel || (d.entity as any).className === 'Channel'));
        if (isChan && title.includes('cloudnest')) {
          channels.push(d);
        }
      }
    } catch (err) {
      console.warn('[GramJS] getCloudNestChannels error:', err);
    }
    return channels;
  }

  async createPrivateVaultChannel(user: TelegramUser): Promise<TelegramSession> {
    const client = await this.ensureConnected();
    const channelTitle = 'CloudNest Private Vault [E2EE]';
    let channelId = '';

    try {
      // 1. Check existing dialogs to find and reuse any existing CloudNest channels
      const existingChannels = await this.getCloudNestChannels();
      if (existingChannels.length > 0) {
        const primary = existingChannels[0];
        channelId = primary.id ? primary.id.toString() : `-100${(primary.entity as any).id.toString()}`;
        console.log(`[GramJS] Reusing existing CloudNest vault channel ${channelId} ("${primary.title || primary.name}")`);
      } else {
        // Create new private broadcast channel
        const createRes = await client.invoke(
          new Api.channels.CreateChannel({
            title: channelTitle,
            about: 'Zero-Knowledge Encrypted Object Store for CloudNest Vault',
            broadcast: true,
            megagroup: false,
          })
        );

        if ('chats' in createRes && Array.isArray(createRes.chats) && createRes.chats[0]) {
          channelId = `-100${createRes.chats[0].id.toString()}`;
        } else {
          channelId = 'me';
        }
      }
    } catch (err) {
      console.warn('[GramJS] Dedicated channel creation failed, using Saved Messages ("me"):', err);
      channelId = 'me';
    }

    const session: TelegramSession = {
      phoneNumber: user.phone,
      dcId: this.dcId,
      channelId,
      channelTitle: channelId === 'me' ? 'Saved Messages [CloudNest Vault]' : channelTitle,
      isConnected: true,
      lastPingMs: 38,
      nodeName: 'Frankfurt DC4',
      accountName: `${user.firstName} ${user.lastName || ''}`.trim() || 'Vault User',
      username: user.username || `@vault_${user.id.toString().slice(-4)}`,
    };

    this.currentSession = session;
    await SecureStorageService.saveTelegramSession(JSON.stringify(session));
    return session;
  }

  private async resolveTargetPeer(channelId?: string): Promise<any> {
    if (!channelId || channelId === 'me' || channelId === '-1000000000') {
      return 'me';
    }

    const client = this.client;
    if (!client) return 'me';

    // 1. Direct entity cache lookup
    try {
      const entity = await client.getInputEntity(channelId);
      if (entity) return entity;
    } catch {
      // Entity not found in in-memory cache, proceed to refresh dialogs
    }

    // 2. Fetch dialogs to prime in-memory entity cache with access hashes
    try {
      const dialogs = await client.getDialogs({ limit: 100 });
      const found = dialogs.find(
        (d) =>
          d.id?.toString() === channelId ||
          d.entity?.id?.toString() === channelId ||
          `-100${d.entity?.id?.toString()}` === channelId ||
          ((d.isChannel || (d.entity as any)?.className === 'Channel') &&
            (d.title || d.name || (d.entity as any)?.title || '')
              .toLowerCase()
              .includes('cloudnest'))
      );
      if (found && found.entity) {
        return await client.getInputEntity(found.entity);
      }
    } catch (err) {
      console.warn('[GramJS] Dialog entity refresh warning:', err);
    }

    // 3. Resilient fallback: Saved Messages ('me')
    console.log('[GramJS] Channel entity unresolvable, falling back to Saved Messages ("me")');
    return 'me';
  }

  async uploadFileStreaming(
    filePath: string,
    fileName: string,
    fileSize: number,
    masterKeyHex?: string,
    onProgress?: (
      progress: number,
      currentPart: number,
      totalParts: number,
      speedText?: string,
      eta?: string
    ) => void,
    shouldAbort?: () => boolean,
    mimeType?: string,
    customConcurrency?: number,
    resumeFromChunk?: number,
    resumeOptions?: {
      existingFileIdHex?: string | null;
      completedParts?: Set<number>;
      onChunkUploaded?: (fileIdHex: string, partIndex: number) => void;
    }
  ): Promise<MTProtoUploadResult> {
    const client = await this.ensureConnected();
    if (this.senderPool) {
      await this.senderPool.ensureReady().catch(() => {});
    }

    let targetPeer: any = 'me';
    try {
      targetPeer = await this.resolveTargetPeer(this.currentSession?.channelId);
    } catch {
      targetPeer = 'me';
    }

    let actualSize = fileSize;
    try {
      const info = await FileSystem.getInfoAsync(filePath);
      if (info.exists && typeof info.size === 'number' && info.size > 0) {
        actualSize = info.size;
      }
    } catch {}

    if (!actualSize || actualSize <= 0) {
      throw new Error(`Cannot upload empty (0-byte) file: ${fileName}`);
    }

    const BLOCK_SIZE = 4 * 1024 * 1024; // 4 MB read block
    const CHUNK_SIZE = 512 * 1024; // 512 KB per MTProto standard
    const totalParts = Math.max(1, Math.ceil(actualSize / CHUNK_SIZE));
    const isLarge = actualSize > 10 * 1024 * 1024; // > 10 MB uses SaveBigFilePart

    const fileIdBytes =
      isLarge && resumeOptions?.existingFileIdHex && resumeOptions.existingFileIdHex.length === 16
        ? Buffer.from(resumeOptions.existingFileIdHex, 'hex')
        : Buffer.from(generateRandomBytes(8));
    const fileIdHex = fileIdBytes.toString('hex');
    const fileId = readBigIntFromBuffer(fileIdBytes, true, true);

    const priorCompleted = isLarge && resumeOptions?.completedParts ? resumeOptions.completedParts : new Set<number>();

    // Only compute MD5 for small files (<= 10MB) where InputFile requires md5Checksum
    // No upload-time SHA-256 calculation to avoid CPU bottlenecks on high throughput transfers
    const md5 = !isLarge ? crypto.createHash('md5') : null;

    // Adaptive chunk workers: >200MB -> 8, <=200MB -> 4
    const remainingPartsCount = Math.max(1, totalParts - priorCompleted.size);
    const CONCURRENCY = customConcurrency || Math.min(getAdaptiveWorkerCount(actualSize), remainingPartsCount);
    const MAX_QUEUE_BUFFER = 32; // Deep producer queue (32 chunks ≈ 16 MB buffer)

    interface PreparedChunk {
      partIndex: number;
      buffer: Buffer;
      length: number;
    }

    const readyQueue: PreparedChunk[] = [];
    let completedPartsCount = priorCompleted.size;
    let uploadedBytesCount = Math.min(actualSize, priorCompleted.size * CHUNK_SIZE);
    const sessionStartBytes = uploadedBytesCount;
    let aborted = false;
    let producerDone = false;
    const consumerWaiters: (() => void)[] = [];
    const producerWaiters: (() => void)[] = [];

    const wakeConsumers = () => {
      while (consumerWaiters.length > 0) {
        const waiter = consumerWaiters.shift();
        if (waiter) waiter();
      }
    };

    const wakeProducers = () => {
      while (producerWaiters.length > 0) {
        const waiter = producerWaiters.shift();
        if (waiter) waiter();
      }
    };

    // Rolling window instantaneous speed & ETA calculation
    const startTime = Date.now();
    let lastSampleTime = startTime;
    let lastSampleBytes = sessionStartBytes;
    let smoothedSpeed = 0;

    const recordProgress = (bytesJustSent: number): { speedText: string; etaText: string } => {
      uploadedBytesCount += bytesJustSent;
      const now = Date.now();
      const deltaMs = now - lastSampleTime;
      if (deltaMs >= 500) {
        const deltaBytes = uploadedBytesCount - lastSampleBytes;
        const instSpeed = deltaBytes / (deltaMs / 1000);
        smoothedSpeed = smoothedSpeed === 0 ? instSpeed : 0.7 * smoothedSpeed + 0.3 * instSpeed;
        lastSampleTime = now;
        lastSampleBytes = uploadedBytesCount;
      } else if (smoothedSpeed === 0) {
        const elapsed = (now - startTime) / 1000;
        if (elapsed > 0.1) {
          smoothedSpeed = (uploadedBytesCount - sessionStartBytes) / elapsed;
        }
      }
      const speedText = formatUploadSpeed(smoothedSpeed);
      const remainingBytes = Math.max(0, actualSize - uploadedBytesCount);
      const etaText = formatUploadEta(remainingBytes, smoothedSpeed);
      return { speedText, etaText };
    };

    // Producer Loop: reads in 4 MB binary blocks, splits into eight 512 KB parts
    const producerLoop = async () => {
      try {
        if (actualSize === 0) {
          readyQueue.push({ partIndex: 0, buffer: Buffer.alloc(0), length: 0 });
          producerDone = true;
          wakeConsumers();
          return;
        }

        let nextBlockStart = 0;
        let nextPartIndex = 0;

        while (nextPartIndex < totalParts) {
          if (aborted || (shouldAbort && shouldAbort())) {
            aborted = true;
            wakeConsumers();
            throw new Error('UPLOAD_ABORTED');
          }

          while (readyQueue.length >= MAX_QUEUE_BUFFER && !aborted) {
            if (shouldAbort && shouldAbort()) {
              aborted = true;
              wakeConsumers();
              throw new Error('UPLOAD_ABORTED');
            }
            await new Promise<void>((resolve) => {
              producerWaiters.push(resolve);
            });
          }

          if (aborted) throw new Error('UPLOAD_ABORTED');

          const blockStart = nextBlockStart;
          const blockLength = Math.min(BLOCK_SIZE, actualSize - blockStart);
          nextBlockStart += blockLength;

          const blockPartsCount = Math.min(
            Math.ceil(blockLength / CHUNK_SIZE),
            totalParts - nextPartIndex
          );
          let allPartsAlreadyUploaded = priorCompleted.size > 0;
          if (allPartsAlreadyUploaded) {
            for (let p = 0; p < blockPartsCount; p++) {
              if (!priorCompleted.has(nextPartIndex + p)) {
                allPartsAlreadyUploaded = false;
                break;
              }
            }
          }
          if (allPartsAlreadyUploaded) {
            nextPartIndex += blockPartsCount;
            continue;
          }

          // Read 4 MB binary block from disk
          let blockBuffer: Buffer;
          try {
            blockBuffer = await readBinaryBlock(filePath, blockStart, blockLength);
          } catch (readErr: any) {
            throw new Error(
              `Failed reading 4MB binary block at offset ${blockStart} for ${fileName}: ${readErr?.message || readErr}`
            );
          }

          // Split into 512 KB MTProto parts using zero-copy subarray views
          for (
            let offset = 0;
            offset < blockBuffer.length && nextPartIndex < totalParts;
            offset += CHUNK_SIZE
          ) {
            const partLength = Math.min(CHUNK_SIZE, blockBuffer.length - offset);
            const partIndex = nextPartIndex++;
            if (priorCompleted.has(partIndex)) {
              continue;
            }
            const partBuffer = blockBuffer.subarray(offset, offset + partLength) as Buffer;

            if (md5) {
              md5.update(partBuffer);
            }

            readyQueue.push({
              partIndex,
              buffer: partBuffer,
              length: partLength,
            });

            wakeConsumers();
          }
        }
      } finally {
        producerDone = true;
        wakeConsumers();
      }
    };

    const getNextChunk = async (): Promise<PreparedChunk | null> => {
      while (true) {
        if (aborted || (shouldAbort && shouldAbort())) {
          aborted = true;
          wakeProducers();
          wakeConsumers();
          throw new Error('UPLOAD_ABORTED');
        }

        if (readyQueue.length > 0) {
          const chunk = readyQueue.shift()!;
          wakeProducers();
          return chunk;
        }

        if (producerDone && readyQueue.length === 0) {
          return null;
        }

        await new Promise<void>((resolve) => {
          consumerWaiters.push(resolve);
        });
      }
    };

    const uploadWorker = async (workerId: number) => {
      while (!aborted) {
        if (shouldAbort && shouldAbort()) {
          aborted = true;
          wakeConsumers();
          wakeProducers();
          throw new Error('UPLOAD_ABORTED');
        }

        const chunk = await getNextChunk();
        if (!chunk) break;

        const { partIndex: i, buffer: rawChunk, length } = chunk;

        let uploaded = false;
        let retries = 0;
        while (!uploaded && retries < 5 && !aborted) {
          if (shouldAbort && shouldAbort()) {
            aborted = true;
            throw new Error('UPLOAD_ABORTED');
          }

          try {
            const req = isLarge
              ? new Api.upload.SaveBigFilePart({
                  fileId,
                  filePart: i,
                  fileTotalParts: totalParts,
                  bytes: rawChunk,
                })
              : new Api.upload.SaveFilePart({
                  fileId,
                  filePart: i,
                  bytes: rawChunk,
                });

            // 15-second per-chunk timeout prevents socket hanging indefinitely and evicts stalled senders
            if (this.senderPool) {
              await this.senderPool.sendWithTimeout(req, 15000);
            } else {
              let timeoutId: any;
              try {
                await Promise.race([
                  client.invoke(req),
                  new Promise((_, reject) => {
                    timeoutId = setTimeout(() => reject(new Error('SOCKET_TIMEOUT')), 15000);
                  }),
                ]);
              } finally {
                if (timeoutId) clearTimeout(timeoutId);
              }
            }

            uploaded = true;
          } catch (uploadErr: any) {
            if (aborted || (shouldAbort && shouldAbort())) {
              aborted = true;
              throw new Error('UPLOAD_ABORTED');
            }
            retries++;
            if (retries >= 5) {
              throw new Error(`Failed to upload part ${i + 1}/${totalParts} after 5 retries: ${uploadErr?.message || uploadErr}`);
            }
            console.warn(`[GramJS] Part ${i + 1}/${totalParts} (worker ${workerId}) retry ${retries}:`, uploadErr?.message || uploadErr);
            if (uploadErr?.errorMessage?.startsWith('FLOOD_WAIT_')) {
              const waitSec = parseInt(uploadErr.errorMessage.split('_')[2], 10) || 2;
              await new Promise((r) => setTimeout(r, waitSec * 1000));
            } else {
              // Exponential backoff with random jitter: (2^(retries - 1) * 500ms) + (0 to 500ms jitter)
              const baseDelay = Math.min(8000, Math.pow(2, retries - 1) * 500);
              const jitter = Math.floor(Math.random() * 500);
              await new Promise((r) => setTimeout(r, baseDelay + jitter));
            }
          }
        }

        if (aborted) {
          throw new Error('UPLOAD_ABORTED');
        }

        if (!uploaded) {
          throw new Error(`Failed to upload part ${i + 1}/${totalParts} after ${retries} retries.`);
        }

        completedPartsCount++;
        if (resumeOptions?.onChunkUploaded) {
          resumeOptions.onChunkUploaded(fileIdHex, i);
        }
        const { speedText, etaText } = recordProgress(length);

        if (onProgress) {
          const progress = completedPartsCount / totalParts;
          onProgress(progress, completedPartsCount, totalParts, speedText, etaText);
        }
      }
    };

    // Run parallel upload workers
    const workers = Array.from({ length: CONCURRENCY }, (_, idx) => uploadWorker(idx + 1));
    try {
      await Promise.all([producerLoop(), ...workers]);
    } catch (err: any) {
      aborted = true;
      wakeConsumers();
      wakeProducers();
      throw err;
    }

    const md5Hash = md5 ? md5.digest('hex') : '';

    const inputFile = isLarge
      ? new Api.InputFileBig({
          id: fileId,
          parts: totalParts,
          name: fileName,
        })
      : new Api.InputFile({
          id: fileId,
          parts: totalParts,
          name: fileName,
          md5Checksum: md5Hash,
        });

    const media = new Api.InputMediaUploadedDocument({
      file: inputFile,
      mimeType: mimeType || 'application/octet-stream',
      attributes: [
        new Api.DocumentAttributeFilename({ fileName }),
      ],
      forceFile: false,
    });

    let sentResult: any = null;
    let finalPeerStr = typeof targetPeer === 'string' ? targetPeer : (this.currentSession?.channelId || 'me');

    const invokeWithTimeout = async (req: any, timeoutMs = 30000) => {
      let tid: any;
      try {
        return await Promise.race([
          client.invoke(req),
          new Promise((_, reject) => {
            tid = setTimeout(() => reject(new Error('SendMedia timed out')), timeoutMs);
          }),
        ]);
      } finally {
        if (tid) clearTimeout(tid);
      }
    };

    try {
      sentResult = await invokeWithTimeout(
        new Api.messages.SendMedia({
          peer: targetPeer,
          media,
          message: fileName + '\n\n#CloudNest',
        })
      );
    } catch (peerErr: any) {
      if (targetPeer !== 'me') {
        console.warn('[GramJS] Streaming upload to channel failed, falling back to Saved Messages ("me"):', peerErr);
        targetPeer = 'me';
        finalPeerStr = 'me';
        sentResult = await invokeWithTimeout(
          new Api.messages.SendMedia({
            peer: 'me',
            media,
            message: fileName + '\n\n#CloudNest',
          })
        );
      } else {
        throw peerErr;
      }
    }

    let messageId = -1;
    try {
      const msgObj = (client as any)._getResponseMessage(null, sentResult, targetPeer);
      if (msgObj && typeof msgObj.id === 'number') {
        messageId = msgObj.id;
      }
    } catch {}

    if (messageId <= 0) {
      if (sentResult && Array.isArray((sentResult as any).updates)) {
        for (const u of (sentResult as any).updates) {
          if (u.message && typeof u.message.id === 'number') {
            messageId = u.message.id;
            break;
          }
          if (typeof u.id === 'number') {
            messageId = u.id;
          }
        }
      } else if (sentResult && typeof (sentResult as any).id === 'number') {
        messageId = (sentResult as any).id;
      }
    }

    return {
      messageId: messageId > 0 ? messageId : 0,
      channelId: finalPeerStr,
      bytesUploaded: actualSize,
      partsCount: totalParts,
      ivHex: '',
      sha256Hash: '',
    };
  }

  async syncFilesFromChannel(channelId?: string): Promise<Omit<FileRecord, 'createdAt' | 'updatedAt'>[]> {
    const client = await this.ensureConnected();
    const effectiveChannelId = channelId || this.currentSession?.channelId || 'me';
    const files: Omit<FileRecord, 'createdAt' | 'updatedAt'>[] = [];
    const seenCompoundKeys = new Set<string>();

    // 1. Gather all CloudNest channels + effective channel + Saved Messages ('me')
    const channelsToScan: { peer: any; peerStr: string; isSavedMessages: boolean }[] = [];

    // Find all CloudNest channels in user's account
    const existingChannels = await this.getCloudNestChannels();
    for (const chan of existingChannels) {
      const peerStr = chan.id ? chan.id.toString() : `-100${(chan.entity as any)?.id?.toString()}`;
      try {
        const peer = await client.getInputEntity(chan.entity || chan.inputEntity || peerStr);
        channelsToScan.push({ peer, peerStr, isSavedMessages: false });
      } catch {
        channelsToScan.push({ peer: peerStr, peerStr, isSavedMessages: false });
      }
    }

    // Also include effectiveChannelId if specified and not already in channelsToScan
    if (effectiveChannelId && effectiveChannelId !== 'me') {
      const alreadyIncluded = channelsToScan.some(
        (c) =>
          c.peerStr === effectiveChannelId ||
          c.peerStr.replace('-100', '') === effectiveChannelId.replace('-100', '')
      );
      if (!alreadyIncluded) {
        try {
          const peer = await this.resolveTargetPeer(effectiveChannelId);
          if (peer !== 'me') {
            channelsToScan.push({ peer, peerStr: effectiveChannelId, isSavedMessages: false });
          }
        } catch {}
      }
    }

    // Always scan Saved Messages ('me')
    channelsToScan.push({ peer: 'me', peerStr: 'me', isSavedMessages: true });

    const parseMessageList = (msgList: any[], sourcePeer: string, isSavedMessages: boolean) => {
      for (const msg of msgList) {
        if (!msg || !msg.id) continue;
        const compoundKey = `${sourcePeer}_${msg.id}`;
        if (seenCompoundKeys.has(compoundKey)) continue;

        const doc = (msg.media && (msg.media.document || msg.document)) || msg.document;
        const photo = (msg.media && (msg.media.photo || msg.photo)) || msg.photo;

        if (!doc && !photo) continue;

        const msgText = (msg.message && typeof msg.message === 'string') ? msg.message : '';
        const isCloudNestTagged = msgText.includes('#CloudNest') || msgText.includes('[CloudNest E2EE]');

        // If scanning Saved Messages ('me'), STRICTLY require #CloudNest or [CloudNest E2EE] tag
        // so personal chats/saved messages are never imported into CloudNest
        if (isSavedMessages && !isCloudNestTagged) {
          continue;
        }

        seenCompoundKeys.add(compoundKey);

        if (doc) {
          let fileName = '';
          if (Array.isArray(doc.attributes)) {
            for (const attr of doc.attributes) {
              if (attr && attr.fileName) {
                fileName = attr.fileName;
                break;
              }
            }
          }
          if (!fileName && msgText.trim()) {
            const firstLine = msgText.trim().split('\n')[0].trim();
            if (!firstLine.startsWith('[CloudNest E2EE]')) {
              fileName = firstLine;
            }
          }
          if (!fileName) {
            fileName = `file_${msg.id}`;
          }

          const ext = fileName.includes('.') ? fileName.split('.').pop() || 'dat' : '';
          const size = Number(doc.size || 0);
          const mimeType = doc.mimeType || 'application/octet-stream';

          files.push({
            id: `file_tg_${sourcePeer}_${msg.id}`,
            folderId: null,
            name: fileName,
            size,
            mimeType,
            extension: ext,
            telegramMessageId: msg.id,
            telegramChannelId: sourcePeer,
            isEncrypted: false,
            encryptionIv: '',
            sha256Hash: '',
            localCachePath: null,
            isFavorite: false,
            isDeleted: false,
          });
        } else if (photo) {
          let fileName = '';
          if (msgText.trim()) {
            const firstLine = msgText.trim().split('\n')[0].trim();
            if (!firstLine.startsWith('[CloudNest E2EE]')) {
              fileName = firstLine;
            }
          }
          if (!fileName) {
            fileName = `photo_${msg.id}.jpg`;
          }
          if (!fileName.includes('.')) {
            fileName += '.jpg';
          }

          const ext = fileName.split('.').pop() || 'jpg';
          let photoSize = 0;
          if (Array.isArray(photo.sizes)) {
            const largest = photo.sizes[photo.sizes.length - 1];
            photoSize = Number(largest?.size || (largest?.bytes ? largest.bytes.length : 0)) || 0;
          }

          files.push({
            id: `file_tg_${sourcePeer}_${msg.id}`,
            folderId: null,
            name: fileName,
            size: photoSize,
            mimeType: 'image/jpeg',
            extension: ext,
            telegramMessageId: msg.id,
            telegramChannelId: sourcePeer,
            isEncrypted: false,
            encryptionIv: '',
            sha256Hash: '',
            localCachePath: null,
            isFavorite: false,
            isDeleted: false,
          });
        }
      }
    };

    // Scan every CloudNest channel and Saved Messages concurrently with incremental minId watermarks
    let settingsDao: any = null;
    try {
      settingsDao = require('../db/dbClient').AppSettingsDao;
    } catch {}

    this.pendingSyncWatermarks = {};

    await Promise.all(
      channelsToScan.map(async (target) => {
        try {
          const watermarkKey = `last_sync_msg_id_${target.peerStr}`;
          let minId = 0;
          if (settingsDao) {
            const saved = await settingsDao.get(watermarkKey);
            if (saved) {
              const parsed = parseInt(saved, 10);
              if (!isNaN(parsed) && parsed > 0) minId = parsed;
            }
          }

          let maxSeenId = minId;
          let offsetId = 0;
          let reachedEnd = false;
          const MAX_PAGES = 20;

          for (let page = 0; page < MAX_PAGES; page++) {
            const opts: any = { limit: 200 };
            if (minId > 0) opts.minId = minId;
            if (offsetId > 0) opts.offsetId = offsetId;

            const msgs = await client.getMessages(target.peer, opts);
            if (!msgs || !Array.isArray(msgs) || msgs.length === 0) {
              reachedEnd = true;
              break;
            }

            for (const m of msgs) {
              if (m && typeof m.id === 'number' && m.id > maxSeenId) {
                maxSeenId = m.id;
              }
            }

            parseMessageList(msgs, target.peerStr, target.isSavedMessages);

            if (msgs.length < 200) {
              reachedEnd = true;
              break;
            }
            const lastMsg = msgs[msgs.length - 1];
            if (!lastMsg || typeof lastMsg.id !== 'number' || lastMsg.id === offsetId) {
              reachedEnd = true;
              break;
            }
            offsetId = lastMsg.id;
          }

          if (maxSeenId > minId && (minId > 0 || reachedEnd)) {
            this.pendingSyncWatermarks[watermarkKey] = maxSeenId;
          }
        } catch (err) {
          console.warn(`[GramJS] getMessages from ${target.peerStr} error:`, err);
        }
      })
    );

    return files;
  }

  async commitSyncWatermarks(): Promise<void> {
    const entries = Object.entries(this.pendingSyncWatermarks);
    if (entries.length === 0) return;
    this.pendingSyncWatermarks = {};
    try {
      const settingsDao = require('../db/dbClient').AppSettingsDao;
      for (const [key, value] of entries) {
        await settingsDao.set(key, String(value));
      }
    } catch {}
  }

  async downloadFile(
    channelId?: string | null,
    messageId?: number | null,
    fileName?: string,
    onProgress?: (progress: number) => void
  ): Promise<string> {
    if (!messageId) {
      throw new Error('Message ID is required to download file from Telegram');
    }

    const client = await this.ensureConnected();
    const effectiveChannelId = channelId || this.currentSession?.channelId || 'me';
    let targetPeer: any = 'me';
    try {
      targetPeer = await this.resolveTargetPeer(effectiveChannelId);
    } catch {
      targetPeer = 'me';
    }

    let messages: any[] = [];
    try {
      messages = await client.getMessages(targetPeer, { ids: [messageId] });
    } catch (err) {
      console.warn('[GramJS] downloadFile getMessages error on targetPeer:', err);
    }

    if ((!messages || messages.length === 0 || !messages[0]) && effectiveChannelId !== 'me') {
      try {
        messages = await client.getMessages('me', { ids: [messageId] });
      } catch (err) {
        console.warn('[GramJS] downloadFile getMessages error on "me":', err);
      }
    }

    let msg = messages && messages[0];

    // Fallback: If not found in targetPeer or 'me', search across any other CloudNest channels
    if (!msg || (!msg.media && !(msg as any).document && !(msg as any).photo)) {
      try {
        const otherChannels = await this.getCloudNestChannels();
        for (const ch of otherChannels) {
          try {
            const chPeer = ch.inputEntity || (await client.getInputEntity(ch.entity || ch.id));
            const chMsgs = await client.getMessages(chPeer, { ids: [messageId] });
            if (chMsgs && chMsgs.length > 0 && (chMsgs[0].media || (chMsgs[0] as any).document || (chMsgs[0] as any).photo)) {
              msg = chMsgs[0];
              break;
            }
          } catch {}
        }
      } catch {}
    }

    if (!msg || (!msg.media && !(msg as any).document && !(msg as any).photo)) {
      throw new Error(`Telegram message #${messageId} not found or contains no downloadable media.`);
    }

    const cleanFileName = (fileName || `file_${messageId}`).replace(/[^a-zA-Z0-9._-]/g, '_');
    const localPath = `${FileSystem.cacheDirectory}tg_${messageId}_${cleanFileName}`;

    await FileSystem.deleteAsync(localPath, { idempotent: true });

    let downloadedSize = 0;
    let totalSize = msg.document?.size ? Number(msg.document.size) : 0;
    if (totalSize === 0 && Array.isArray((msg.photo as any)?.sizes)) {
      const sizes = (msg.photo as any).sizes;
      const largest = sizes[sizes.length - 1];
      totalSize = Number(largest?.size || (largest?.bytes ? largest.bytes.length : 0)) || 0;
    }
    const WRITE_FLUSH_BYTES = 4 * 1024 * 1024; // 4 MB buffered flush

    const flushChunks = async (chunks: Buffer[]) => {
      if (chunks.length === 0) return;
      const combined = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
      await FileSystem.writeAsStringAsync(localPath, combined.toString('base64'), {
        encoding: FileSystem.EncodingType.Base64,
        append: true,
      });
    };

    let usedParallelDownload = false;
    const doc = msg.document;
    if (
      doc &&
      totalSize > 1024 * 1024 &&
      doc.id &&
      doc.accessHash &&
      doc.fileReference
    ) {
      try {
        if (this.senderPool) {
          await this.senderPool.ensureReady().catch(() => {});
        }
        const PART_SIZE = 512 * 1024; // 512 KB (4096-aligned)
        const totalParts = Math.ceil(totalSize / PART_SIZE);
        const CONCURRENCY = Math.min(4, totalParts);
        const location = new Api.InputDocumentFileLocation({
          id: doc.id,
          accessHash: doc.accessHash,
          fileReference: doc.fileReference,
          thumbSize: '',
        });

        const completedBuffers = new Map<number, Buffer>();
        let nextPartToRequest = 0;
        let nextPartToWrite = 0;
        let pendingFlush: Buffer[] = [];
        let pendingFlushBytes = 0;
        let writeChain: Promise<void> = Promise.resolve();
        let wroteAnyToDisk = false;
        let downloadAborted = false;

        const enqueueFlush = () => {
          while (!downloadAborted && completedBuffers.has(nextPartToWrite)) {
            const buf = completedBuffers.get(nextPartToWrite)!;
            completedBuffers.delete(nextPartToWrite);
            nextPartToWrite++;
            pendingFlush.push(buf);
            pendingFlushBytes += buf.length;
            if (pendingFlushBytes >= WRITE_FLUSH_BYTES) {
              const batch = pendingFlush;
              pendingFlush = [];
              pendingFlushBytes = 0;
              wroteAnyToDisk = true;
              writeChain = writeChain.then(() => (downloadAborted ? undefined : flushChunks(batch)));
            }
          }
        };

        const downloadWorker = async () => {
          while (!downloadAborted) {
            const partIdx = nextPartToRequest++;
            if (partIdx >= totalParts) break;
            const offset = partIdx * PART_SIZE;
            const req = new Api.upload.GetFile({
              location,
              offset: BigInt(offset) as any,
              limit: PART_SIZE,
              precise: true,
            });
            const res: any = this.senderPool
              ? await this.senderPool.sendWithTimeout(req, 15000)
              : await client.invoke(req);

            if (downloadAborted) break;
            if (!res || !res.bytes || res.className === 'upload.FileCdnRedirect') {
              downloadAborted = true;
              throw new Error('CDN_OR_EMPTY_FALLBACK');
            }

            const chunkBuf = Buffer.from(res.bytes);
            completedBuffers.set(partIdx, chunkBuf);
            downloadedSize += chunkBuf.length;
            enqueueFlush();

            if (onProgress && totalSize > 0) {
              onProgress(Math.min(1, downloadedSize / totalSize));
            }
          }
        };

        try {
          await Promise.all(Array.from({ length: CONCURRENCY }, () => downloadWorker()));
          enqueueFlush();
          if (pendingFlush.length > 0) {
            const finalBatch = pendingFlush;
            pendingFlush = [];
            writeChain = writeChain.then(() => flushChunks(finalBatch));
          }
          await writeChain;
          usedParallelDownload = true;
        } catch (parallelErr) {
          downloadAborted = true;
          await writeChain.catch(() => {});
          if (wroteAnyToDisk) {
            await FileSystem.deleteAsync(localPath, { idempotent: true });
          }
          downloadedSize = 0;
          throw parallelErr;
        }
      } catch (err) {
        console.warn('[GramJS] Parallel download fallback to iterDownload:', (err as any)?.message || err);
      }
    }

    if (!usedParallelDownload) {
      let pendingFlush: Buffer[] = [];
      let pendingFlushBytes = 0;

      for await (const chunk of client.iterDownload({ file: msg, requestSize: 512 * 1024 })) {
        const chunkBuf = Buffer.from(chunk as any);
        downloadedSize += chunkBuf.length;
        pendingFlush.push(chunkBuf);
        pendingFlushBytes += chunkBuf.length;

        if (pendingFlushBytes >= WRITE_FLUSH_BYTES) {
          const batch = pendingFlush;
          pendingFlush = [];
          pendingFlushBytes = 0;
          await flushChunks(batch);
        }

        if (onProgress && totalSize > 0) {
          onProgress(Math.min(1, downloadedSize / totalSize));
        }
      }

      if (pendingFlush.length > 0) {
        await flushChunks(pendingFlush);
      }
    }

    // Trigger LRU cache sweep asynchronously to enforce the configured cache cap
    try {
      const { CacheManager } = require('../storage/cacheManager');
      CacheManager.purgeLruCache().catch(() => {});
    } catch {}

    return localPath;
  }

  async downloadThumbnail(
    channelId?: string | null,
    messageId?: number | null
  ): Promise<string | null> {
    if (!messageId || messageId <= 0) return null;
    const thumbPath = `${FileSystem.cacheDirectory}thumb_${messageId}.jpg`;
    try {
      const info = await FileSystem.getInfoAsync(thumbPath);
      if (info.exists) return thumbPath;

      const client = await this.ensureConnected();
      const targetPeer = await this.resolveTargetPeer(channelId || this.currentSession?.channelId).catch(() => 'me');
      const msgs = await client.getMessages(targetPeer, { ids: [messageId] });
      const msg = msgs?.[0];
      if (!msg) return null;

      const thumbData = await client.downloadMedia(msg, { thumb: 0 });
      if (!thumbData || typeof thumbData === 'string') return null;

      const buf = Buffer.from(thumbData as any);
      if (buf.length === 0) return null;

      await FileSystem.writeAsStringAsync(thumbPath, buf.toString('base64'), {
        encoding: FileSystem.EncodingType.Base64,
      });
      return thumbPath;
    } catch {
      return null;
    }
  }


  async signOut(): Promise<void> {
    if (this.senderPool) {
      try {
        await this.senderPool.destroy();
      } catch {}
      this.senderPool = null;
    }
    if (this.client) {
      try {
        await this.client.invoke(new Api.auth.LogOut());
        await this.client.disconnect();
      } catch {}
      this.client = null;
    }
    this.connected = false;
    this.currentSession = null;
    this.stringSession = new StringSession('');
    await SecureStorageService.clearGramjsSession();
    await SecureStorageService.clearTelegramSession();
    await SecureStorageService.clearMasterKey();
    try {
      const { clearAllVaultData } = require('../db/dbClient');
      await clearAllVaultData();
    } catch {}
  }

  async deleteMessage(channelId?: string | null, messageId?: number | null): Promise<boolean> {
    if (!messageId || messageId <= 0) return false;
    try {
      const client = await this.ensureConnected();
      let targetPeer: any = 'me';
      try {
        targetPeer = await this.resolveTargetPeer(channelId || this.currentSession?.channelId);
      } catch {
        targetPeer = 'me';
      }
      await client.deleteMessages(targetPeer, [messageId], { revoke: true });
      return true;
    } catch (err: any) {
      console.warn(`[GramJS] Delete message #${messageId} error:`, err?.message || err);
      return false;
    }
  }

  isConnected(): boolean {
    return this.connected;
  }

  getSession(): TelegramSession | null {
    return this.currentSession;
  }
}

export const GramJSClient = new GramJSClientService();
