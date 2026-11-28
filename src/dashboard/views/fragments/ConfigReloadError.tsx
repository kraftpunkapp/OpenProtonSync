import type { FC } from 'hono/jsx';
import { t } from '../../i18n/index.js';

/** One red line while the last configuration reload stays refused. Renders nothing otherwise. */
export const ConfigReloadError: FC<{ message: string | null }> = ({ message }) => {
  if (!message) return null;
  return (
    <div role="alert" class="mb-6 flex flex-col gap-2">
      <div class="break-all rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-200">
        {t('config.reloadRefused', { message })}
      </div>
    </div>
  );
};
