import type { TaskAssetManifest } from '../../../../preview-components/src/internal/task-assets'
import type { AssetTransferApi } from './path-assets-transfer'
import { call } from './tasks'

export const taskAssetRoute = (task: string) => `/v1/tasks/${encodeURIComponent(task)}/assets`
export const readTaskAssetManifest = (task: string) => call<TaskAssetManifest>('GET', taskAssetRoute(task) + '/manifest')

export const pathAssetTransfers: AssetTransferApi = {
  check: (task, blobs, signal, derivation) => call('POST', taskAssetRoute(task) + '/uploads', { blobs, derivation }, undefined, { signal }),
  claim: (url, signal) => call('POST', url, undefined, undefined, { signal }),
  put: (url, bytes, signal) => call('PUT', url, new Blob([Buffer.from(bytes)], { type: 'application/octet-stream' }), undefined, { signal }),
  complete: (url, signal) => call('POST', url, undefined, undefined, { signal }),
}
