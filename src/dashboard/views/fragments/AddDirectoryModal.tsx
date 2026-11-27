import type { FC } from 'hono/jsx';
import { Icon } from './Icon.js';
import { t } from '../../i18n/index.js';

export const AddDirectoryModal: FC = () => {
  return (
    <div id="add-dir-modal" class="fixed inset-0 z-50 flex items-center justify-center">
      {/* Backdrop */}
      <div class="absolute inset-0 bg-black/60"></div>

      {/* Modal */}
      <div class="relative bg-gray-800 border border-gray-700 rounded-xl p-6 w-full max-w-lg shadow-xl">
        <h3 class="text-lg font-semibold text-white mb-1">{t('modal.addTitle')}</h3>
        <p class="text-sm text-gray-400 mb-5">{t('modal.addText')}</p>

        <form
          hx-post="/api/add-directory"
          hx-target="#sync-dirs-list"
          hx-swap="innerHTML"
          {...{
            'hx-on::after-request': `if(event.detail.successful) showToast(${JSON.stringify(t('toast.configUpdated'))}, 'success')`,
          }}
        >
          {/* Local Path */}
          <div class="mb-4">
            <label class="block text-xs text-gray-500 mb-1">{t('mapping.localPath')}</label>
            <input
              type="text"
              name="source_path"
              placeholder={t('mapping.localPathPlaceholder')}
              class="w-full px-3 py-2 bg-gray-900 border border-gray-600 rounded-lg text-white font-mono text-sm focus:outline-none focus:border-proton"
              required
            />
          </div>

          {/* Remote Root */}
          <div class="mb-6">
            <div class="flex items-center gap-1 mb-1">
              <label class="block text-xs text-gray-500">{t('mapping.remoteRoot')}</label>
              <div class="relative group">
                <Icon name="info" class="w-3 h-3 text-gray-500 cursor-help" />
                <div class="absolute left-1/2 -translate-x-1/2 bottom-full mb-2 px-3 py-2 bg-gray-900 border border-gray-600 rounded-lg text-xs text-gray-300 w-96 opacity-0 invisible group-hover:opacity-100 group-hover:visible transition-all z-10">
                  {t('mapping.remoteRootHelp')}
                </div>
              </div>
            </div>
            <input
              type="text"
              name="remote_root"
              placeholder="/"
              class="w-full px-3 py-2 bg-gray-900 border border-gray-600 rounded-lg text-white font-mono text-sm focus:outline-none focus:border-proton"
            />
          </div>

          <div class="mb-6">
            <label class="block text-xs text-gray-500 mb-1">{t('mapping.direction')}</label>
            <select
              name="sync_mode"
              class="w-full px-3 py-2 bg-gray-900 border border-gray-600 rounded-lg text-white text-sm focus:outline-none focus:border-proton"
            >
              <option value="upload">{t('mapping.uploadRecommended')}</option>
              <option value="upload_add">{t('mapping.uploadAdd')}</option>
              <option value="two_way">{t('mapping.twoWaySync')}</option>
            </select>
            <p class="mt-2 text-xs text-amber-300/90">{t('modal.betaWarning')}</p>
          </div>

          <div class="mb-6">
            <label class="block text-xs text-gray-500 mb-1">{t('mapping.exclude')}</label>
            <textarea
              name="exclude_globs"
              placeholder={'private\n*.tmp\n**/*.raw'}
              rows={3}
              class="w-full px-3 py-2 bg-gray-900 border border-gray-600 rounded-lg text-white font-mono text-sm focus:outline-none focus:border-proton"
            ></textarea>
            <p class="mt-2 text-xs text-gray-500">{t('modal.excludeHint')}</p>
          </div>

          {/* Buttons */}
          <div class="flex justify-end gap-3">
            <button
              type="button"
              onclick="document.getElementById('add-dir-modal').remove()"
              class="px-4 py-2 bg-gray-700 hover:bg-gray-600 text-white text-sm font-medium rounded-lg transition-colors"
            >
              {t('action.cancel')}
            </button>
            <button
              type="submit"
              class="px-4 py-2 bg-proton hover:bg-proton-dark text-white text-sm font-medium rounded-lg transition-colors"
            >
              {t('action.add')}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
