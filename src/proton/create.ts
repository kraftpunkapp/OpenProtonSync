/**
 * Proton Drive - Create File or Directory
 *
 * Creates a file or directory on Proton Drive.
 * - For files: uploads the file content. If the file exists, creates a new revision, or
 *   (keepExistingRemote) renames the existing file to a kept name first.
 * - For directories: creates an empty directory. If it exists, does nothing.
 *
 * Path handling:
 * - If the path starts with my_files/, that prefix is stripped.
 * - Parent directories are created automatically if they don't exist.
 */

import { statSync, type Stats } from 'fs';
import { extname } from 'path';
import type {
  CreateProtonDriveClient,
  RelocateProtonDriveClient,
  UploadMetadata,
  UploadController,
  CreateResult,
} from './types.js';
import { parsePath, findFileByName, findFolderByName } from './utils.js';
import { logger } from '../logger.js';
import { computeFileSha1 } from '../sync/fileState.js';

// Re-export the client type for backwards compatibility
export type { CreateProtonDriveClient, CreateResult } from './types.js';

// ============================================================================
// Path Creation
// ============================================================================

/**
 * Create a folder idempotently. Concurrent jobs may race while creating the
 * same parent; in that case, resolve the folder created by the winning job.
 */
async function createFolderOrFindExisting(
  client: CreateProtonDriveClient,
  parentFolderUid: string,
  folderName: string,
  modificationTime?: Date
): Promise<string> {
  const existingFolderUid = await findFolderByName(client, parentFolderUid, folderName);
  if (existingFolderUid) return existingFolderUid;

  const result = await client.createFolder(parentFolderUid, folderName, modificationTime);
  if (result.ok && result.value) return result.value.uid;

  // Another concurrent job may have created the same folder after our lookup.
  for (const delayMs of [100, 300, 750]) {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    const racedFolderUid = await findFolderByName(client, parentFolderUid, folderName);
    if (racedFolderUid) {
      logger.debug(`Folder already existed after concurrent create: ${folderName}`);
      return racedFolderUid;
    }
  }

  throw new Error(`Failed to create directory "${folderName}": ${result.error}`);
}

/**
 * Ensure all directories in the path exist, creating them if necessary.
 * Returns the UID of the final (deepest) folder.
 *
 * This is O(d) API calls where d = path depth, which is unavoidable for tree traversal.
 * Once we need to create a folder, all subsequent folders must be created (no more searching).
 */
async function ensureRemotePath(
  client: CreateProtonDriveClient,
  rootFolderUid: string,
  pathParts: string[]
): Promise<string> {
  let currentFolderUid = rootFolderUid;
  let needToCreate = false;

  for (const folderName of pathParts) {
    if (needToCreate) {
      // Once we start creating, all subsequent folders need to be created
      currentFolderUid = await createFolderOrFindExisting(client, currentFolderUid, folderName);
    } else {
      // Search for existing folder
      const existingFolderUid = await findFolderByName(client, currentFolderUid, folderName);

      if (existingFolderUid) {
        currentFolderUid = existingFolderUid;
      } else {
        // Folder doesn't exist, create it and all subsequent folders
        currentFolderUid = await createFolderOrFindExisting(client, currentFolderUid, folderName);
        needToCreate = true; // All subsequent folders must be created
      }
    }
  }

  return currentFolderUid;
}

// ============================================================================
// Media Type Detection
// ============================================================================

/**
 * Basic MIME type lookup by file extension. Falls back to application/octet-stream.
 */
function guessMediaType(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  const map: Record<string, string> = {
    '.txt': 'text/plain',
    '.md': 'text/markdown',
    '.json': 'application/json',
    '.pdf': 'application/pdf',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
    '.html': 'text/html',
    '.htm': 'text/html',
    '.css': 'text/css',
    '.js': 'application/javascript',
    '.ts': 'application/typescript',
    '.mp4': 'video/mp4',
    '.mov': 'video/quicktime',
    '.mkv': 'video/x-matroska',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.zip': 'application/zip',
    '.tar': 'application/x-tar',
    '.gz': 'application/gzip',
    '.7z': 'application/x-7z-compressed',
    '.exe': 'application/vnd.microsoft.portable-executable',
    '.deb': 'application/vnd.debian.binary-package',
    '.iso': 'application/x-iso9660-image',
    '.latex': 'application/x-latex',
    '.tex': 'application/x-tex',
    '.doc': 'application/msword',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.odt': 'application/vnd.oasis.opendocument.text',
    '.xls': 'application/vnd.ms-excel',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.odf': 'application/vnd.oasis.opendocument.formula',
    '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
    '.ppt': 'application/vnd.ms-powerpoint',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    '.odp': 'application/vnd.oasis.opendocument.presentation',
    '.odc': 'application/vnd.oasis.opendocument.chart',
    '.csv': 'text/csv',
    '.xml': 'application/xml',
  };

  return map[ext] ?? 'application/octet-stream';
}

// ============================================================================
// Kept Copies
// ============================================================================

/** Client able to rename the remote file a new local file must not overwrite. */
export type KeepingProtonDriveClient = CreateProtonDriveClient &
  Pick<RelocateProtonDriveClient, 'renameNode'>;

function pad(value: number, length = 2): string {
  return String(value).padStart(length, '0');
}

/** "<name> (kept YYYY-MM-DD HHMMSS[ n]).<ext>", in local time. */
function keptName(fileName: string, now: Date, attempt: number): string {
  const ext = extname(fileName);
  const base = ext ? fileName.slice(0, -ext.length) : fileName;
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const suffix = attempt > 1 ? ` ${attempt}` : '';
  return `${base} (kept ${date} ${time}${suffix})${ext}`;
}

/** A kept name that no child of the folder uses, even in another Unicode form. */
async function uniqueKeptName(
  client: CreateProtonDriveClient,
  folderUid: string,
  fileName: string
): Promise<string> {
  const taken = new Set<string>();
  for await (const node of client.iterateFolderChildren(folderUid)) {
    if (node.ok && node.value) taken.add(node.value.name.normalize('NFC'));
  }
  const now = new Date();
  for (let attempt = 1; ; attempt++) {
    const name = keptName(fileName, now, attempt);
    if (!taken.has(name.normalize('NFC'))) return name;
  }
}

/**
 * Move an existing remote file out of the way of a new local file of the same name.
 * Throws when the rename fails: the upload must then wait for a retry.
 */
async function keepExistingFile(
  client: KeepingProtonDriveClient,
  folderUid: string,
  fileUid: string,
  fileName: string
): Promise<void> {
  const name = await uniqueKeptName(client, folderUid, fileName);
  const result = await client.renameNode(fileUid, name);
  if (!result.ok) {
    const reason = result.error instanceof Error ? result.error.message : String(result.error);
    throw new Error(`Failed to keep existing remote file "${fileName}" as "${name}": ${reason}`);
  }
  logger.info(`[add-only] Kept existing remote file "${fileName}" as "${name}"`);
}

// ============================================================================
// File Upload
// ============================================================================

/** Options of an upload. */
export interface UploadOptions {
  /**
   * A different (or unverifiable) remote file of the same name is renamed to a kept name
   * instead of receiving a new revision. For new local files of add-only mappings.
   */
  keepExistingRemote?: boolean;
}

async function uploadFile(
  client: KeepingProtonDriveClient,
  targetFolderUid: string,
  localFilePath: string,
  fileName: string,
  fileStat: Stats,
  options: UploadOptions
): Promise<{ nodeUid: string; contentSha1: string | null }> {
  const fileSize = Number(fileStat.size);

  // Check if file already exists in the target folder
  const existingFile = await findFileByName(client, targetFolderUid, fileName);

  const metadata: UploadMetadata = {
    mediaType: guessMediaType(localFilePath),
    expectedSize: fileSize,
    modificationTime: fileStat.mtime,
    overrideExistingDraftByOtherClient: true,
  };

  let uploadController: UploadController;
  let localSha1: string | null = null;

  if (existingFile) {
    // Compare files using SHA1 digest - skip upload only if hashes match
    try {
      const remoteSha1 = existingFile.activeRevision?.claimedDigests?.sha1;
      const localMtime = fileStat.mtime.getTime();
      const remoteMtime = existingFile.updatedAt
        ? new Date(existingFile.updatedAt).getTime()
        : undefined;

      logger.debug(
        `Remote file check for ${fileName}: ` +
          `remoteSha1=${remoteSha1 || 'none'}, ` +
          `remoteMtime=${remoteMtime}, localMtime=${localMtime}`
      );

      if (remoteSha1) {
        // Compare using SHA1 digest - most reliable method
        localSha1 = await computeFileSha1(localFilePath);
        logger.debug(`SHA1 comparison for ${fileName}: remote=${remoteSha1}, local=${localSha1}`);

        if (localSha1 && localSha1.toLowerCase() === remoteSha1.toLowerCase()) {
          // SHA1 matches - files are identical, skip upload
          logger.info(`Skipping upload for ${fileName} - SHA1 digests match`);
          return { nodeUid: existingFile.uid, contentSha1: localSha1 };
        }

        // SHA1 differs - content is different, always upload
        logger.info(`Uploading new revision for ${fileName} - SHA1 digests differ`);
      } else {
        // No SHA1 available from remote - upload to ensure content is current
        logger.debug(`No SHA1 digest available for ${fileName}, uploading`);
      }
    } catch (error) {
      // If metadata parsing fails, fall through to uploading (a revision, or a kept copy)
      logger.warn(`Failed to compare remote metadata for ${fileName}: ${error}`);
    }

    if (options.keepExistingRemote) {
      await keepExistingFile(client, targetFolderUid, existingFile.uid, existingFile.name);
      const fileUploader = await client.getFileUploader(targetFolderUid, fileName, metadata);
      const webStream = Bun.file(localFilePath).stream();
      uploadController = await fileUploader.uploadFromStream(webStream, []);
    } else {
      const revisionUploader = await client.getFileRevisionUploader(existingFile.uid, metadata);
      const webStream = Bun.file(localFilePath).stream();
      uploadController = await revisionUploader.uploadFromStream(webStream, []);
    }
  } else {
    const fileUploader = await client.getFileUploader(targetFolderUid, fileName, metadata);
    const webStream = Bun.file(localFilePath).stream();
    uploadController = await fileUploader.uploadFromStream(webStream, []);
  }

  // Wait for completion
  const { nodeUid } = await uploadController.completion();

  // Compute SHA1 for local caching (skip if already computed during comparison)
  if (!localSha1) {
    localSha1 = await computeFileSha1(localFilePath);
  }
  return { nodeUid, contentSha1: localSha1 };
}

// ============================================================================
// Directory Creation
// ============================================================================

async function createDirectory(
  client: CreateProtonDriveClient,
  targetFolderUid: string,
  dirName: string,
  modificationTime?: Date
): Promise<string> {
  return createFolderOrFindExisting(client, targetFolderUid, dirName, modificationTime);
}

// ============================================================================
// Public API
// ============================================================================

/**
 * Create a file or directory on Proton Drive.
 *
 * @param client - The Proton Drive client
 * @param localPath - The local file path to read from (e.g., "/Users/foo/my_files/bar.txt")
 * @param remotePath - The remote path on Proton Drive (e.g., "backup/my_files/bar.txt")
 * @param dryRun - If true, skip network calls and return dummy result
 * @param options - See UploadOptions
 * @returns CreateResult with success status and node UID
 */
export async function createNode(
  client: KeepingProtonDriveClient,
  localPath: string,
  remotePath: string,
  dryRun = false,
  options: UploadOptions = {}
): Promise<CreateResult> {
  if (dryRun) {
    return {
      success: true,
      nodeUid: 'dry-run-node-uid',
      parentNodeUid: 'dry-run-parent-uid',
      isDirectory: false,
      contentSha1: null,
    };
  }
  // Check if path exists locally
  let pathStat: Stats | null = null;
  let isDirectory = false;

  try {
    pathStat = statSync(localPath);
    isDirectory = pathStat.isDirectory();
  } catch {
    // Path doesn't exist locally - treat as directory creation if ends with /
    if (remotePath.endsWith('/')) {
      isDirectory = true;
    } else {
      return {
        success: false,
        error: `Local path not found: ${localPath}. For creating a new directory, add a trailing slash to remotePath.`,
        isDirectory: false,
        contentSha1: null,
      };
    }
  }

  const { parentParts, name } = parsePath(remotePath);

  // Get root folder
  const rootFolder = await client.getMyFilesRootFolder();

  if (!rootFolder.ok || !rootFolder.value) {
    return {
      success: false,
      error: `Failed to get root folder: ${rootFolder.error}`,
      isDirectory,
      contentSha1: null,
    };
  }

  const rootFolderUid = rootFolder.value.uid;

  // Ensure parent directories exist
  let targetFolderUid = rootFolderUid;

  if (parentParts.length > 0) {
    targetFolderUid = await ensureRemotePath(client, rootFolderUid, parentParts);
  }

  // Create file or directory
  try {
    if (isDirectory) {
      const nodeUid = await createDirectory(client, targetFolderUid, name, pathStat?.mtime);
      return {
        success: true,
        nodeUid,
        parentNodeUid: targetFolderUid,
        isDirectory: true,
        contentSha1: null,
      };
    } else {
      if (!pathStat) {
        return {
          success: false,
          error: `Cannot upload file: stat unavailable for ${localPath}`,
          isDirectory: false,
          contentSha1: null,
        };
      }
      const { nodeUid, contentSha1 } = await uploadFile(
        client,
        targetFolderUid,
        localPath,
        name,
        pathStat,
        options
      );
      return {
        success: true,
        nodeUid,
        parentNodeUid: targetFolderUid,
        isDirectory: false,
        contentSha1,
      };
    }
  } catch (error) {
    return {
      success: false,
      error: (error as Error).message,
      isDirectory,
      contentSha1: null,
    };
  }
}
