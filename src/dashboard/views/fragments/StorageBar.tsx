import type { FC } from 'hono/jsx';
import { formatBytes, type StorageQuota } from '../../../proton/quota.js';
import { getUiLanguage, t } from '../../i18n/index.js';

/** Used, total and free space of the Proton Drive account. */
export const StorageBar: FC<{ quota: StorageQuota | null }> = ({ quota }) => {
  const size = (bytes: number) => formatBytes(bytes, getUiLanguage());
  const percent = quota ? Math.min(100, (quota.usedBytes / quota.totalBytes) * 100) : 0;
  return (
    <section class="rounded-2xl border border-white/8 bg-white/4 p-5">
      <div class="mb-3 flex items-center justify-between">
        <h2 class="text-xs font-semibold uppercase tracking-[0.18em] text-slate-500">
          {t('storage.title')}
        </h2>
        {quota ? null : <span class="text-xs text-slate-600">{t('storage.unavailable')}</span>}
      </div>
      {quota ? (
        <>
          <div
            class="h-2 overflow-hidden rounded-full bg-slate-950"
            role="progressbar"
            aria-label={t('storage.title')}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(percent)}
          >
            <div class="h-full rounded-full bg-cyan-300" style={`width: ${percent}%`}></div>
          </div>
          <div class="mt-2 flex flex-wrap justify-between gap-2 text-xs">
            <span class="text-slate-300">
              {t('storage.used', {
                used: size(quota.usedBytes),
                total: size(quota.totalBytes),
              })}
            </span>
            <span class="text-slate-500">
              {t('storage.free', {
                free: size(Math.max(0, quota.totalBytes - quota.usedBytes)),
              })}
            </span>
          </div>
        </>
      ) : null}
    </section>
  );
};
