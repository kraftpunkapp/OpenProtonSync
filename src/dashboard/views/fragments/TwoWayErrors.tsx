import type { FC } from 'hono/jsx';
import type { TwoWayError } from '../../../sync/twoWayStatus.js';
import { t } from '../../i18n/index.js';

/** One red line per two-way mapping whose last check failed. Renders nothing otherwise. */
export const TwoWayErrors: FC<{ errors: TwoWayError[] }> = ({ errors }) => {
  if (errors.length === 0) return null;
  return (
    <div role="alert" class="mb-6 flex flex-col gap-2">
      {errors.map(({ sourcePath, message }) => (
        <div class="break-all rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-200">
          {t('twoWay.error', { sourcePath, message })}
        </div>
      ))}
    </div>
  );
};
