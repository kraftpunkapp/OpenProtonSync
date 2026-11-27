import { basename } from 'node:path';
import { SyncEventType, type SyncEventType as SyncEventTypeValue } from '../../../db/schema.js';
import type { RemoteDeleteBehavior } from '../../../config.js';
import { t, uiLocale } from '../../i18n/index.js';

export function formatPath(path: string): string {
  return basename(path);
}

export function formatTime(date: Date | string | undefined): string {
  if (!date) return '';
  const d = typeof date === 'string' ? new Date(date) : date;
  return d.toLocaleTimeString(uiLocale());
}

export function formatJobAction(
  eventType: SyncEventTypeValue,
  phase: 'pending' | 'active' | 'complete',
  deleteBehavior?: RemoteDeleteBehavior
): string {
  if (eventType === SyncEventType.DELETE) {
    if (!deleteBehavior) {
      return phase === 'complete' ? t('job.removedFromDrive') : t('job.removingFromDrive');
    }
    if (phase === 'complete') {
      return deleteBehavior === 'trash' ? t('job.movedToTrash') : t('job.deletedFromDrive');
    }
    return deleteBehavior === 'trash' ? t('job.movingToTrash') : t('job.deletingFromDrive');
  }
  if (eventType === SyncEventType.CREATE_DIR) {
    return phase === 'complete' ? t('job.folderCreated') : t('job.creatingFolder');
  }
  if (eventType === SyncEventType.UPDATE) {
    return phase === 'complete' ? t('job.updateUploaded') : t('job.uploadingUpdate');
  }
  return phase === 'complete' ? t('job.uploaded') : t('job.uploading');
}
