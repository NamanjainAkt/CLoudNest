// app/file/[fileId].tsx
import React, { useState, useEffect } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  Alert,
  Share,
  ActivityIndicator,
} from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import {
  ArrowLeft,
  Star,
  MoreVertical,
  ShieldCheck,
  Cloud,
  ZoomIn,
  ZoomOut,
  Download,
  Share2,
  FolderInput,
  Edit2,
  Trash2,
  FileText,
  Eye,
  AlertCircle,
} from 'lucide-react-native';
import * as Sharing from 'expo-sharing';
import * as FileSystem from 'expo-file-system/legacy';
import * as MediaLibrary from 'expo-media-library/legacy';
import { useTheme } from '../../theme/ThemeContext';
import { FileDao } from '../../services/db/dbClient';
import { FileRecord } from '../../services/types/models';
import { MTProtoClient } from '../../services/telegram/mtprotoClient';
import { useVaultStore } from '../../store/useVaultStore';
import { PillButton } from '../../components/common/PillButton';
import { FullScreenPreviewModal } from '../../components/file-manager/FullScreenPreviewModal';
import { RenameFileModal } from '../../components/file-manager/RenameFileModal';
import { MoveFileModal } from '../../components/file-manager/MoveFileModal';
import { CustomConfirmDialog } from '../../components/common/CustomConfirmDialog';

export default function FileDetailsScreen() {
  const { colors, typography, radii } = useTheme();
  const router = useRouter();
  const params = useLocalSearchParams<{ fileId: string }>();
  const moveToTrash = useVaultStore((s) => s.moveToTrash);
  const toggleFavorite = useVaultStore((s) => s.toggleFavorite);
  const renameFile = useVaultStore((s) => s.renameFile);
  const moveFile = useVaultStore((s) => s.moveFile);

  const [file, setFile] = useState<FileRecord | null>(null);
  const [zoom, setZoom] = useState(100);
  const [isFavorite, setIsFavorite] = useState(false);
  const [previewModalVisible, setPreviewModalVisible] = useState(false);
  const [renameModalVisible, setRenameModalVisible] = useState(false);
  const [moveModalVisible, setMoveModalVisible] = useState(false);
  const [actionSheetVisible, setActionSheetVisible] = useState(false);
  const [deleteConfirmVisible, setDeleteConfirmVisible] = useState(false);
  const [deleteLoading, setDeleteLoading] = useState(false);
  const [isDownloadingFromCloud, setIsDownloadingFromCloud] = useState(false);
  const [downloadProgress, setDownloadProgress] = useState(0);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const inFlightDownloadRef = React.useRef<Promise<string | null> | null>(null);

  const fetchFromCloud = async (item: FileRecord): Promise<string | null> => {
    if (!item.telegramMessageId) return null;
    if (inFlightDownloadRef.current) {
      return inFlightDownloadRef.current;
    }

    const promise = (async () => {
      setIsDownloadingFromCloud(true);
      setDownloadError(null);
      setDownloadProgress(0);
      try {
        const downloadedPath = await MTProtoClient.downloadFile(
          item.telegramChannelId,
          item.telegramMessageId,
          item.name,
          (progress) => {
            setDownloadProgress(progress);
          }
        );
        setFile((prev) => (prev ? { ...prev, localCachePath: downloadedPath } : null));
        setIsDownloadingFromCloud(false);
        await FileDao.updateLocalCachePath(item.id, downloadedPath);
        return downloadedPath;
      } catch (err: any) {
        console.warn('[FileDetailsScreen] Cloud download failed:', err);
        setDownloadError(err?.message || 'Could not fetch file from Telegram Cloud');
        setIsDownloadingFromCloud(false);
        return null;
      } finally {
        inFlightDownloadRef.current = null;
      }
    })();

    inFlightDownloadRef.current = promise;
    return promise;
  };

  useEffect(() => {
    let isMounted = true;
    async function load() {
      if (params.fileId) {
        const item = await FileDao.getFileById(params.fileId);
        if (item && isMounted) {
          setFile(item);
          setIsFavorite(item.isFavorite);

          // Check if local cache file actually exists on disk
          let exists = false;
          if (item.localCachePath) {
            try {
              const info = await FileSystem.getInfoAsync(item.localCachePath);
              exists = info.exists;
            } catch {}
          }

          if (!exists && item.telegramMessageId) {
            fetchFromCloud(item);
          }
        }
      }
    }
    load();
    return () => {
      isMounted = false;
    };
  }, [params.fileId]);

  const handleToggleFav = async () => {
    if (file) {
      await toggleFavorite(file.id);
      setIsFavorite((prev) => !prev);
    }
  };

  const handleDelete = () => {
    setActionSheetVisible(false);
    setDeleteConfirmVisible(true);
  };

  const handleConfirmDelete = async () => {
    if (file) {
      try {
        setDeleteLoading(true);
        await moveToTrash(file.id);
        setDeleteLoading(false);
        setDeleteConfirmVisible(false);
        router.back();
      } catch {
        setDeleteLoading(false);
        setDeleteConfirmVisible(false);
      }
    }
  };

  const handleDownloadFile = async () => {
    if (!file) return;
    try {
      let targetPath = file.localCachePath;
      let exists = false;
      if (targetPath) {
        try {
          const info = await FileSystem.getInfoAsync(targetPath);
          exists = info.exists;
        } catch {}
      }

      if (!exists && file.telegramMessageId) {
        targetPath = await fetchFromCloud(file);
      }

      const ext = file.extension.toLowerCase();
      const isMedia = ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'mp4', 'mov', 'mkv', 'webm', '3gp'].includes(ext);

      if (isMedia && targetPath) {
        try {
          const perm = await MediaLibrary.requestPermissionsAsync();
          if (perm.granted || perm.status === 'granted') {
            await MediaLibrary.saveToLibraryAsync(targetPath);
            Alert.alert('Download Complete', 'Saved to your device gallery!');
            return;
          }
        } catch (mediaErr) {
          console.warn('MediaLibrary save error:', mediaErr);
        }
      }

      if (targetPath) {
        const canShare = await Sharing.isAvailableAsync();
        if (canShare) {
          await Sharing.shareAsync(targetPath, {
            mimeType: file.mimeType,
            dialogTitle: `Download / Save ${file.name}`,
          });
          Alert.alert('Download Ready', 'File is downloaded and ready to save/export.');
          return;
        }
        Alert.alert('Download Ready', 'File is downloaded and saved in your device storage.');
      } else {
        Alert.alert('Download Failed', 'Could not retrieve file from Telegram Cloud.');
      }
    } catch (err: any) {
      setIsDownloadingFromCloud(false);
      console.error('Download error:', err);
      Alert.alert('Download Error', err?.message || 'Failed to download file.');
    }
  };

  const handleShareFile = async () => {
    if (!file) return;
    try {
      let targetPath = file.localCachePath || null;
      let exists = false;
      if (targetPath) {
        try {
          const info = await FileSystem.getInfoAsync(targetPath);
          exists = info.exists;
        } catch {}
      }
      if (!exists && file.telegramMessageId) {
        targetPath = await fetchFromCloud(file);
      }
      if (targetPath) {
        const canShare = await Sharing.isAvailableAsync();
        if (canShare) {
          await Sharing.shareAsync(targetPath, {
            mimeType: file.mimeType,
            dialogTitle: `Share ${file.name}`,
          });
          return;
        }
      }
      await Share.share({
        message: `CloudNest File: ${file.name} (${(file.size / (1024 * 1024)).toFixed(2)} MB)`,
        title: file.name,
      });
    } catch (err) {
      console.warn('Share error:', err);
    }
  };

  const handleRename = async (newName: string) => {
    if (file) {
      await renameFile(file.id, newName);
      setFile((prev) => (prev ? { ...prev, name: newName } : null));
    }
  };

  const handleMove = async (targetFolderId: string | null) => {
    if (file) {
      await moveFile(file.id, targetFolderId);
      setFile((prev) => (prev ? { ...prev, folderId: targetFolderId } : null));
    }
  };

  const sizeMB = file ? (file.size / (1024 * 1024)).toFixed(2) : '2.40';

  return (
    <View style={[styles.screen, { backgroundColor: colors.surface }]}>
      {/* Header */}
      <View
        style={[
          styles.headerRow,
          {
            backgroundColor: colors.surface,
            borderBottomColor: colors.borderSubtle,
          },
        ]}
      >
        <TouchableOpacity
          onPress={() => router.back()}
          style={styles.iconBtn}
          activeOpacity={0.7}
        >
          <ArrowLeft size={20} color={colors.onSurface} />
        </TouchableOpacity>

        <Text
          style={[typography.headlineSm, { color: colors.onSurface, flex: 1, marginLeft: 8 }]}
          numberOfLines={1}
        >
          File Details
        </Text>

        <View style={styles.headerRightActions}>
          <TouchableOpacity
            onPress={handleToggleFav}
            style={[
              styles.iconBtn,
              { backgroundColor: colors.surfaceContainer },
            ]}
            activeOpacity={0.7}
          >
            <Star
              size={18}
              color={isFavorite ? colors.tertiary : colors.onSurfaceVariant}
              fill={isFavorite ? colors.tertiary : 'transparent'}
            />
          </TouchableOpacity>

          <TouchableOpacity
            onPress={() => setActionSheetVisible(true)}
            style={[
              styles.iconBtn,
              { backgroundColor: colors.surfaceContainer, marginLeft: 8 },
            ]}
            activeOpacity={0.7}
          >
            <MoreVertical size={18} color={colors.onSurfaceVariant} />
          </TouchableOpacity>
        </View>
      </View>

      <ScrollView
        contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 12, paddingBottom: 100 }}
        showsVerticalScrollIndicator={false}
      >
        {/* Contextual Path Pill */}
        <View style={styles.pathPillContainer}>
          <View
            style={[
              styles.pathPill,
              { backgroundColor: colors.surfaceContainer },
            ]}
          >
            <View style={[styles.pulseDot, { backgroundColor: colors.primary }]} />
            <Text style={[typography.monoSm, { color: colors.onSurfaceVariant }]}>
              Home / {file?.name || ''}
            </Text>
          </View>
        </View>

        {/* Document Preview Visual Frame */}
        <View
          style={[
            styles.previewContainer,
            {
              backgroundColor: colors.surfaceContainerLowest,
              borderColor: colors.borderSubtle,
              borderRadius: radii.default,
            },
          ]}
        >
          {/* Top Cloud Badges */}
          <View style={styles.previewTopBar}>
            <View
              style={[
                styles.enclaveBadge,
                { backgroundColor: colors.surfaceDim + 'CC' },
              ]}
            >
              <ShieldCheck size={13} color={colors.primary} />
              <Text
                style={[
                  typography.monoSm,
                  { color: colors.onSurface, marginLeft: 4, fontSize: 10 },
                ]}
              >
                Cloud Synced
              </Text>
            </View>

            <View
              style={[
                styles.confidentialPill,
                { backgroundColor: colors.primaryContainer + '30' },
              ]}
            >
              <Cloud size={11} color={colors.primary} />
              <Text style={[typography.labelSm, { color: colors.primary, fontSize: 10, marginLeft: 3 }]}>
                Direct Cloud
              </Text>
            </View>
          </View>

          {/* Simulated Document Mock Card */}
          {isDownloadingFromCloud ? (
            <View style={styles.cloudDownloadContainer}>
              <Cloud size={44} color={colors.primary} />
              <ActivityIndicator size="small" color={colors.primary} style={{ marginTop: 14 }} />
              <Text
                style={[
                  typography.headlineSm,
                  { color: colors.onSurface, marginTop: 12, textAlign: 'center', fontSize: 16 },
                ]}
              >
                Fetching from Telegram Cloud...
              </Text>
              <Text
                style={[
                  typography.monoSm,
                  { color: colors.onSurfaceVariant, marginTop: 4, fontSize: 11 },
                ]}
              >
                {downloadProgress > 0
                  ? `${Math.round(downloadProgress * 100)}% downloaded`
                  : 'Downloading file on demand…'}
              </Text>
            </View>
          ) : downloadError && !file?.localCachePath ? (
            <View style={styles.cloudDownloadContainer}>
              <AlertCircle size={44} color={colors.error} />
              <Text
                style={[
                  typography.headlineSm,
                  { color: colors.onSurface, marginTop: 12, textAlign: 'center', fontSize: 16 },
                ]}
              >
                Download Failed
              </Text>
              <Text
                style={[
                  typography.monoSm,
                  { color: colors.onSurfaceVariant, marginTop: 4, fontSize: 11, textAlign: 'center' },
                ]}
              >
                {downloadError}
              </Text>
              <TouchableOpacity
                onPress={() => file && fetchFromCloud(file)}
                style={{
                  backgroundColor: colors.primary,
                  marginTop: 14,
                  paddingHorizontal: 16,
                  paddingVertical: 8,
                  borderRadius: radii.full,
                }}
                activeOpacity={0.8}
              >
                <Text style={[typography.labelSm, { color: colors.onPrimary }]}>Retry Download</Text>
              </TouchableOpacity>
            </View>
          ) : (
            <TouchableOpacity
              style={[
                styles.mockCard,
                {
                  backgroundColor: colors.surfaceContainerHighest,
                  borderRadius: radii.default,
                  transform: [{ scale: zoom / 100 }],
                },
              ]}
              activeOpacity={0.8}
              onPress={() => setPreviewModalVisible(true)}
            >
              <FileText size={48} color={colors.primary} style={{ opacity: 0.8 }} />
              <Text
                style={[
                  typography.headlineSm,
                  { color: colors.onSurface, marginTop: 12, textAlign: 'center' },
                ]}
                numberOfLines={1}
              >
                {file?.name || 'document.pdf'}
              </Text>
              <View style={{ flexDirection: 'row', alignItems: 'center', marginTop: 6 }}>
                <Eye size={13} color={colors.primary} style={{ marginRight: 4 }} />
                <Text
                  style={[
                    typography.monoSm,
                    { color: colors.primary, fontWeight: '600', fontSize: 11 },
                  ]}
                >
                  Tap to Open Full Preview
                </Text>
              </View>

              {/* Watermark */}
              <Text
                style={[
                  typography.display,
                  styles.watermarkText,
                  { color: colors.onSurface },
                ]}
              >
                CLOUD STORAGE
              </Text>
            </TouchableOpacity>
          )}

          {/* Floating Bottom Controller Overlay */}
          <View
            style={[
              styles.pageControllerBar,
              { backgroundColor: colors.surfaceDim + 'DD' },
            ]}
          >
            <Text style={[typography.monoSm, { color: colors.onSurfaceVariant }]}>
              {file?.extension?.toUpperCase() || 'FILE'} Preview
            </Text>

            <View style={styles.zoomControls}>
              <TouchableOpacity
                onPress={() => setZoom((z) => Math.max(50, z - 25))}
                style={styles.zoomBtn}
              >
                <ZoomOut size={14} color={colors.onSurface} />
              </TouchableOpacity>
              <Text style={[typography.monoSm, { color: colors.onSurface, marginHorizontal: 6 }]}>
                {zoom}%
              </Text>
              <TouchableOpacity
                onPress={() => setZoom((z) => Math.min(200, z + 25))}
                style={styles.zoomBtn}
              >
                <ZoomIn size={14} color={colors.onSurface} />
              </TouchableOpacity>
            </View>
          </View>
        </View>

        {/* Metadata Bento Grid */}
        <View
          style={[
            styles.metaBento,
            {
              backgroundColor: colors.surfaceContainer,
              borderColor: colors.borderSubtle,
              borderRadius: radii.default,
            },
          ]}
        >
          <View style={styles.metaRow}>
            <Text style={[typography.bodySm, { color: colors.onSurfaceVariant }]}>File Size</Text>
            <Text style={[typography.monoSm, { color: colors.onSurface, fontWeight: '600' }]}>
              {sizeMB} MB ({file?.size || 0} bytes)
            </Text>
          </View>

          <View style={[styles.metaRow, { borderTopColor: colors.borderSubtle, borderTopWidth: 1 }]}>
            <Text style={[typography.bodySm, { color: colors.onSurfaceVariant }]}>File Type</Text>
            <Text style={[typography.monoSm, { color: colors.onSurface }]}>
              {file?.extension ? `${file.extension.toUpperCase()} File` : (file?.mimeType || 'Document')}
            </Text>
          </View>

          <View style={[styles.metaRow, { borderTopColor: colors.borderSubtle, borderTopWidth: 1 }]}>
            <Text style={[typography.bodySm, { color: colors.onSurfaceVariant }]}>Cloud Storage ID</Text>
            <Text style={[typography.monoSm, { color: colors.primary }]}>
              {file?.telegramMessageId ? `#${file.telegramMessageId}` : 'Saved on Device'}
            </Text>
          </View>

          <View style={[styles.metaRow, { borderTopColor: colors.borderSubtle, borderTopWidth: 1 }]}>
            <Text style={[typography.bodySm, { color: colors.onSurfaceVariant }]}>Cloud Status</Text>
            <Text style={[typography.monoSm, { color: colors.secondary, fontSize: 11, fontWeight: '600' }]}>
              Synced & Verified
            </Text>
          </View>
        </View>

        {/* Action Buttons */}
        <View style={styles.actionsContainer}>
          {/* Prominent Download & Share Buttons */}
          <View style={styles.primaryButtonsRow}>
            <TouchableOpacity
              style={[styles.primaryActionBtn, { backgroundColor: colors.primary }]}
              onPress={handleDownloadFile}
              activeOpacity={0.8}
              accessibilityRole="button"
              accessibilityLabel="Download File"
            >
              <Download size={18} color={colors.onPrimary} style={{ marginRight: 8 }} />
              <Text style={[typography.labelMd, { color: colors.onPrimary, fontWeight: '700', fontSize: 14 }]}>
                Download
              </Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={[
                styles.primaryActionBtn,
                {
                  backgroundColor: colors.surfaceContainerHigh,
                  borderColor: colors.borderSubtle,
                  borderWidth: 1,
                },
              ]}
              onPress={handleShareFile}
              activeOpacity={0.8}
              accessibilityRole="button"
              accessibilityLabel="Share File"
            >
              <Share2 size={18} color={colors.primary} style={{ marginRight: 8 }} />
              <Text style={[typography.labelMd, { color: colors.primary, fontWeight: '600', fontSize: 14 }]}>
                Share
              </Text>
            </TouchableOpacity>
          </View>

          {/* Fullscreen Preview Action */}
          <TouchableOpacity
            style={[
              styles.previewActionBtn,
              {
                backgroundColor: colors.surfaceContainer,
                borderColor: colors.borderSubtle,
                borderRadius: radii.full,
              },
            ]}
            onPress={() => setPreviewModalVisible(true)}
            activeOpacity={0.8}
            accessibilityRole="button"
            accessibilityLabel="Open File Preview"
          >
            <Eye size={16} color={colors.primary} style={{ marginRight: 8 }} />
            <Text style={[typography.labelMd, { color: colors.onSurface, fontWeight: '600' }]}>
              Open Full Preview
            </Text>
          </TouchableOpacity>

          <View style={styles.actionRowGrid}>
            <TouchableOpacity
              onPress={() => setMoveModalVisible(true)}
              style={[
                styles.actionPillBtn,
                {
                  backgroundColor: colors.surfaceContainer,
                  borderColor: colors.borderSubtle,
                  borderRadius: radii.full,
                },
              ]}
              activeOpacity={0.8}
            >
              <FolderInput size={15} color={colors.onSurface} style={{ marginRight: 6 }} />
              <Text style={[typography.labelSm, { color: colors.onSurface }]}>Move</Text>
            </TouchableOpacity>

            <TouchableOpacity
              onPress={() => setRenameModalVisible(true)}
              style={[
                styles.actionPillBtn,
                {
                  backgroundColor: colors.surfaceContainer,
                  borderColor: colors.borderSubtle,
                  borderRadius: radii.full,
                },
              ]}
              activeOpacity={0.8}
            >
              <Edit2 size={15} color={colors.onSurface} style={{ marginRight: 6 }} />
              <Text style={[typography.labelSm, { color: colors.onSurface }]}>Rename</Text>
            </TouchableOpacity>

            <TouchableOpacity
              onPress={handleDelete}
              style={[
                styles.actionPillBtn,
                {
                  backgroundColor: colors.errorContainer + '25',
                  borderColor: colors.error + '40',
                  borderRadius: radii.full,
                },
              ]}
              activeOpacity={0.8}
            >
              <Trash2 size={15} color={colors.error} style={{ marginRight: 6 }} />
              <Text style={[typography.labelSm, { color: colors.error }]}>Delete</Text>
            </TouchableOpacity>
          </View>
        </View>
      </ScrollView>

      {/* In-App Fullscreen Preview Modal */}
      {file && (
        <FullScreenPreviewModal
          visible={previewModalVisible}
          onClose={() => setPreviewModalVisible(false)}
          file={file}
        />
      )}

      {/* Options Action Sheet Modal */}
      {actionSheetVisible && (
        <View
          style={[
            StyleSheet.absoluteFill,
            { backgroundColor: 'rgba(0,0,0,0.6)', justifyContent: 'flex-end', zIndex: 100 },
          ]}
        >
          <TouchableOpacity
            style={StyleSheet.absoluteFill}
            activeOpacity={1}
            onPress={() => setActionSheetVisible(false)}
          />
          <View
            style={{
              backgroundColor: colors.surfaceContainerLow,
              borderTopLeftRadius: 24,
              borderTopRightRadius: 24,
              padding: 20,
              paddingBottom: 36,
              borderTopWidth: 1,
              borderColor: colors.borderSubtle,
            }}
          >
            <Text style={[typography.headlineSm, { color: colors.onSurface, marginBottom: 16 }]}>
              {file?.name || 'File Options'}
            </Text>

            <TouchableOpacity
              onPress={() => {
                setActionSheetVisible(false);
                setPreviewModalVisible(true);
              }}
              style={{ flexDirection: 'row', alignItems: 'center', paddingVertical: 14 }}
            >
              <Eye size={18} color={colors.primary} style={{ marginRight: 12 }} />
              <Text style={[typography.bodyMd, { color: colors.onSurface }]}>Open Preview</Text>
            </TouchableOpacity>

            <TouchableOpacity
              onPress={() => {
                setActionSheetVisible(false);
                handleToggleFav();
              }}
              style={{ flexDirection: 'row', alignItems: 'center', paddingVertical: 14 }}
            >
              <Star size={18} color={isFavorite ? colors.tertiary : colors.onSurfaceVariant} style={{ marginRight: 12 }} />
              <Text style={[typography.bodyMd, { color: colors.onSurface }]}>
                {isFavorite ? 'Remove from Favorites' : 'Add to Favorites'}
              </Text>
            </TouchableOpacity>

            <TouchableOpacity
              onPress={() => {
                setActionSheetVisible(false);
                setRenameModalVisible(true);
              }}
              style={{ flexDirection: 'row', alignItems: 'center', paddingVertical: 14 }}
            >
              <Edit2 size={18} color={colors.onSurface} style={{ marginRight: 12 }} />
              <Text style={[typography.bodyMd, { color: colors.onSurface }]}>Rename File</Text>
            </TouchableOpacity>

            <TouchableOpacity
              onPress={() => {
                setActionSheetVisible(false);
                setMoveModalVisible(true);
              }}
              style={{ flexDirection: 'row', alignItems: 'center', paddingVertical: 14 }}
            >
              <FolderInput size={18} color={colors.onSurface} style={{ marginRight: 12 }} />
              <Text style={[typography.bodyMd, { color: colors.onSurface }]}>Move to Folder</Text>
            </TouchableOpacity>

            <TouchableOpacity
              onPress={() => {
                setActionSheetVisible(false);
                handleDelete();
              }}
              style={{ flexDirection: 'row', alignItems: 'center', paddingVertical: 14 }}
            >
              <Trash2 size={18} color={colors.error} style={{ marginRight: 12 }} />
              <Text style={[typography.bodyMd, { color: colors.error, fontWeight: '600' }]}>Move to Trash</Text>
            </TouchableOpacity>
          </View>
        </View>
      )}

      {/* Rename File Modal */}
      <RenameFileModal
        visible={renameModalVisible}
        initialName={file?.name || ''}
        onClose={() => setRenameModalVisible(false)}
        onRename={handleRename}
      />

      {/* Move File Modal */}
      <MoveFileModal
        visible={moveModalVisible}
        currentFolderId={file?.folderId || null}
        onClose={() => setMoveModalVisible(false)}
        onMove={handleMove}
      />

      {/* Custom Move to Trash Dialog */}
      <CustomConfirmDialog
        visible={deleteConfirmVisible}
        title="Move to Trash"
        message={`Are you sure you want to move "${file?.name || 'this file'}" to trash? It will be automatically purged after 30 days.`}
        confirmLabel="Move to Trash"
        isDestructive
        icon="trash"
        confirmLoading={deleteLoading}
        onConfirm={handleConfirmDelete}
        onCancel={() => setDeleteConfirmVisible(false)}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingTop: 48,
    paddingBottom: 12,
    borderBottomWidth: 1,
  },
  iconBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerRightActions: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  pathPillContainer: {
    alignItems: 'flex-start',
    marginVertical: 6,
  },
  pathPill: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
  },
  pulseDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    marginRight: 6,
  },
  previewContainer: {
    borderWidth: 1,
    overflow: 'hidden',
    position: 'relative',
    marginVertical: 10,
    height: 300,
  },
  previewTopBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: 10,
    zIndex: 10,
  },
  enclaveBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 999,
  },
  confidentialPill: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
  },
  mockCard: {
    margin: 20,
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    position: 'relative',
  },
  watermarkText: {
    position: 'absolute',
    opacity: 0.06,
    transform: [{ rotate: '-25deg' }],
    fontSize: 36,
  },
  pageControllerBar: {
    position: 'absolute',
    bottom: 10,
    left: 10,
    right: 10,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
  },
  zoomControls: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  zoomBtn: {
    padding: 4,
  },
  metaBento: {
    borderWidth: 1,
    padding: 14,
    marginVertical: 10,
  },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 8,
  },
  actionsContainer: {
    marginTop: 10,
  },
  primaryButtonsRow: {
    flexDirection: 'row',
    gap: 10,
    marginBottom: 10,
  },
  primaryActionBtn: {
    flex: 1,
    height: 48,
    borderRadius: 24,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
  },
  previewActionBtn: {
    height: 44,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 12,
  },
  actionRowGrid: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: 8,
  },
  actionPillBtn: {
    flex: 1,
    height: 42,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
  },
  cloudDownloadContainer: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
  },
});
