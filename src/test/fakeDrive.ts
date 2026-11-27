/**
 * In-memory Proton Drive client for tests.
 *
 * Mirrors the behaviour of the adapted SDK client that the sync engine relies on.
 * Mutations never emit events on their own: tests call `emitEvent`.
 */

import type {
  CreateFolderResult,
  DeleteResult,
  DriveEvent,
  EventSubscription,
  FileDownloader,
  FileRevisionUploader,
  FileUploader,
  NodeData,
  NodeResult,
  ProtonDriveClient,
  RevisionData,
  RootFolderResult,
  UploadController,
  UploadMetadata,
} from '../proton/types.js';
import { normalizeRemoteRoot } from '../sync/paths.js';

const ROOT_UID = 'fake-root';

interface FakeRevision {
  data: RevisionData;
  content: Uint8Array;
}

interface FakeNode {
  uid: string;
  parentUid?: string;
  name: string;
  type: 'file' | 'folder';
  mediaType?: string;
  creationTime: Date;
  trashTime?: Date;
  revision?: FakeRevision;
}

interface Subscription {
  treeEventScopeId: string;
  callback: (event: DriveEvent) => Promise<void>;
}

export class FakeDriveClient implements ProtonDriveClient {
  /** Event scope shared by every node of this drive. */
  readonly treeEventScopeId = 'fake-tree-scope';
  /** Paths passed through `trashNodes`, in call order. */
  readonly trashedPaths: string[] = [];
  /** Paths permanently deleted through `deleteNodes`, in call order. */
  readonly deletedPaths: string[] = [];
  /** Folder paths whose listing yields `{ ok: false }`. */
  readonly failListingOf = new Set<string>();
  /** When set, `subscribeToTreeEvents` throws it. */
  subscribeError: Error | null = null;

  private readonly nodes = new Map<string, FakeNode>([
    [ROOT_UID, { uid: ROOT_UID, name: 'root', type: 'folder', creationTime: new Date() }],
  ]);
  private readonly subscriptions = new Set<Subscription>();
  private sequence = 0;

  // ==========================================================================
  // Test helpers (act as another Proton client would)
  // ==========================================================================

  /** Create a file and its parents, or add a revision to it. Returns the file UID. */
  putFile(remotePath: string, content: string): string {
    const parts = splitPath(remotePath);
    const name = parts.pop();
    if (!name) throw new Error(`Not a file path: ${remotePath}`);

    let parentUid = ROOT_UID;
    for (const part of parts) {
      const folder = this.findChild(parentUid, part) ?? this.addNode(parentUid, part, 'folder');
      if (folder.type !== 'folder') throw new Error(`Not a folder on the way to ${remotePath}`);
      parentUid = folder.uid;
    }

    const file = this.findChild(parentUid, name) ?? this.addNode(parentUid, name, 'file');
    if (file.type !== 'file') throw new Error(`Not a file: ${remotePath}`);
    this.addRevision(file, new TextEncoder().encode(content), new Date());
    return file.uid;
  }

  /** Make a node and its descendants disappear, without trashing them. */
  removeNode(remotePath: string): void {
    const node = this.findByPath(remotePath);
    if (!node || node.uid === ROOT_UID) throw new Error(`Cannot remove: ${remotePath}`);
    this.dropSubtree(node.uid);
  }

  readFile(remotePath: string): string | undefined {
    const content = this.findByPath(remotePath)?.revision?.content;
    return content && new TextDecoder().decode(content);
  }

  /** Sorted paths of every node outside the trash. */
  listPaths(): string[] {
    return [...this.nodes.values()]
      .filter((node) => node.uid !== ROOT_UID && !this.isTrashed(node))
      .map((node) => this.pathOf(node))
      .sort();
  }

  /** Deliver an event to the live subscriptions of its scope. */
  async emitEvent(event: DriveEvent): Promise<void> {
    for (const subscription of [...this.subscriptions]) {
      if (subscription.treeEventScopeId === event.treeEventScopeId) {
        await subscription.callback(event);
      }
    }
  }

  // ==========================================================================
  // ProtonDriveClient
  // ==========================================================================

  async *iterateFolderChildren(folderUid: string): AsyncIterable<NodeResult> {
    const folder = this.requireNode(folderUid);
    const path = this.pathOf(folder);
    if ([...this.failListingOf].some((failing) => normalizeRemoteRoot(failing) === path)) {
      yield { ok: false, error: new Error(`Listing failed: ${path}`) };
      return;
    }
    for (const child of this.childrenOf(folderUid)) {
      yield { ok: true, value: this.snapshot(child) };
    }
  }

  async getMyFilesRootFolder(): Promise<RootFolderResult> {
    return { ok: true, value: this.snapshot(this.requireNode(ROOT_UID)) };
  }

  async getNode(nodeUid: string): Promise<NodeData> {
    return this.snapshot(this.requireNode(nodeUid));
  }

  async getFileDownloader(nodeUid: string): Promise<FileDownloader> {
    const content = this.requireNode(nodeUid).revision?.content;
    if (!content) throw new Error(`No content to download: ${nodeUid}`);

    return {
      downloadToStream(stream, onProgress) {
        const done = (async () => {
          const writer = (stream as WritableStream<Uint8Array>).getWriter();
          try {
            if (content.length > 0) await writer.write(content.slice());
            onProgress?.(content.length);
            await writer.close();
          } finally {
            writer.releaseLock();
          }
        })();
        return {
          completion: () => done,
          isDownloadCompleteWithSignatureIssues: () => false,
        };
      },
    };
  }

  async subscribeToTreeEvents(
    treeEventScopeId: string,
    callback: (event: DriveEvent) => Promise<void>
  ): Promise<EventSubscription> {
    if (this.subscribeError) throw this.subscribeError;
    const subscription = { treeEventScopeId, callback };
    this.subscriptions.add(subscription);
    return { dispose: () => void this.subscriptions.delete(subscription) };
  }

  async createFolder(
    parentNodeUid: string,
    name: string,
    _modificationTime?: Date
  ): Promise<CreateFolderResult> {
    try {
      this.requireFreeName(parentNodeUid, name);
      return { ok: true, value: this.snapshot(this.addNode(parentNodeUid, name, 'folder')) };
    } catch (error) {
      return { ok: false, error };
    }
  }

  async getFileUploader(
    parentFolderUid: string,
    name: string,
    metadata: UploadMetadata
  ): Promise<FileUploader> {
    this.requireFreeName(parentFolderUid, name);
    return this.uploader(metadata, (content, modificationTime) => {
      this.requireFreeName(parentFolderUid, name);
      const file = this.addNode(parentFolderUid, name, 'file');
      file.mediaType = metadata.mediaType;
      return { file, revision: this.addRevision(file, content, modificationTime) };
    });
  }

  async getFileRevisionUploader(
    nodeUid: string,
    metadata: UploadMetadata
  ): Promise<FileRevisionUploader> {
    const file = this.requireNode(nodeUid);
    if (file.type !== 'file') throw new Error(`Not a file: ${nodeUid}`);
    return this.uploader(metadata, (content, modificationTime) => {
      if (this.nodes.get(nodeUid) !== file || this.isTrashed(file)) {
        throw new Error(`File is no longer available: ${nodeUid}`);
      }
      file.mediaType = metadata.mediaType;
      return { file, revision: this.addRevision(file, content, modificationTime) };
    });
  }

  async *trashNodes(nodeUids: string[]): AsyncIterable<DeleteResult> {
    for (const uid of nodeUids) {
      const node = this.nodes.get(uid);
      if (!node || uid === ROOT_UID) {
        yield { ok: false, error: new Error(`Node not found: ${uid}`) };
      } else if (node.trashTime) {
        yield { ok: false, error: new Error(`Node already trashed: ${uid}`) };
      } else {
        this.trashedPaths.push(this.pathOf(node));
        node.trashTime = new Date();
        yield { ok: true };
      }
    }
  }

  /** As on Proton Drive, only trashed nodes can be permanently deleted. */
  async *deleteNodes(nodeUids: string[]): AsyncIterable<DeleteResult> {
    for (const uid of nodeUids) {
      const node = this.nodes.get(uid);
      if (!node?.trashTime) {
        yield { ok: false, error: new Error(`Node is not in the trash: ${uid}`) };
      } else {
        this.deletedPaths.push(this.pathOf(node));
        this.dropSubtree(uid);
        yield { ok: true };
      }
    }
  }

  async renameNode(nodeUid: string, newName: string): Promise<NodeResult> {
    try {
      const node = this.requireNode(nodeUid);
      if (!node.parentUid) throw new Error('Cannot rename the root folder');
      if (node.name !== newName) this.requireFreeName(node.parentUid, newName);
      node.name = newName;
      return { ok: true, value: this.snapshot(node) };
    } catch (error) {
      return { ok: false, error };
    }
  }

  async *moveNodes(nodeUids: string[], newParentNodeUid: string): AsyncIterable<NodeResult> {
    for (const uid of nodeUids) {
      try {
        const node = this.requireNode(uid);
        if (!node.parentUid) throw new Error('Cannot move the root folder');
        if (this.ancestorsOf(this.requireNode(newParentNodeUid)).includes(node)) {
          throw new Error('Cannot move a folder into itself');
        }
        if (node.parentUid !== newParentNodeUid) {
          this.requireFreeName(newParentNodeUid, node.name);
        }
        node.parentUid = newParentNodeUid;
        yield { ok: true, value: this.snapshot(node) };
      } catch (error) {
        yield { ok: false, error };
      }
    }
  }

  // ==========================================================================
  // Internals
  // ==========================================================================

  private uploader(
    metadata: UploadMetadata,
    commit: (content: Uint8Array, modificationTime: Date) => { file: FakeNode; revision: string }
  ): FileUploader {
    return {
      async uploadFromStream(stream, _thumbnails, onProgress): Promise<UploadController> {
        const done = (async () => {
          const content = new Uint8Array(await new Response(stream).arrayBuffer());
          if (content.length !== metadata.expectedSize) {
            throw new Error(
              `Upload size mismatch: expected ${metadata.expectedSize}, got ${content.length}`
            );
          }
          const { file, revision } = commit(content, metadata.modificationTime ?? new Date());
          onProgress?.(content.length);
          return { nodeUid: file.uid, nodeRevisionUid: revision };
        })();
        // The failure is reported by completion(); avoid an unhandled rejection before that.
        done.catch(() => undefined);
        return { pause: () => {}, resume: () => {}, completion: () => done };
      },
    };
  }

  private addNode(parentUid: string, name: string, type: FakeNode['type']): FakeNode {
    const node: FakeNode = {
      uid: `fake-node-${++this.sequence}`,
      parentUid,
      name,
      type,
      creationTime: new Date(),
    };
    this.nodes.set(node.uid, node);
    return node;
  }

  /** Replace the active revision of a file and return the new revision UID. */
  private addRevision(file: FakeNode, content: Uint8Array, modificationTime: Date): string {
    const uid = `fake-revision-${++this.sequence}`;
    file.revision = {
      content,
      data: {
        uid,
        state: 'active',
        creationTime: new Date(),
        storageSize: content.length,
        claimedSize: content.length,
        claimedModificationTime: modificationTime,
        claimedDigests: { sha1: new Bun.CryptoHasher('sha1').update(content).digest('hex') },
      },
    };
    return uid;
  }

  /** Copy of a node, so that callers never observe later mutations. */
  private snapshot(node: FakeNode): NodeData {
    const revision = node.revision && structuredClone(node.revision.data);
    return {
      uid: node.uid,
      parentUid: node.parentUid,
      name: node.name,
      type: node.type,
      mediaType: node.mediaType,
      isShared: false,
      isSharedPublicly: false,
      creationTime: node.creationTime,
      trashTime: node.trashTime,
      totalStorageSize: revision?.storageSize,
      treeEventScopeId: this.treeEventScopeId,
      activeRevision: revision,
      size: revision?.claimedSize,
      updatedAt: revision?.claimedModificationTime,
    };
  }

  private requireNode(uid: string): FakeNode {
    const node = this.nodes.get(uid);
    if (!node) throw new Error(`Node not found: ${uid}`);
    return node;
  }

  private requireFreeName(parentUid: string, name: string): void {
    const parent = this.requireNode(parentUid);
    if (parent.type !== 'folder' || this.isTrashed(parent)) {
      throw new Error(`Not an available folder: ${parentUid}`);
    }
    if (this.findChild(parentUid, name)) {
      throw new Error(`A node with the same name already exists: ${name}`);
    }
  }

  /** Children outside the trash. */
  private childrenOf(parentUid: string): FakeNode[] {
    return [...this.nodes.values()].filter(
      (node) => node.parentUid === parentUid && !node.trashTime
    );
  }

  private findChild(parentUid: string, name: string): FakeNode | undefined {
    return this.childrenOf(parentUid).find((node) => node.name === name);
  }

  private findByPath(remotePath: string): FakeNode | undefined {
    let node = this.nodes.get(ROOT_UID);
    for (const part of splitPath(remotePath)) {
      node = node && this.findChild(node.uid, part);
    }
    return node;
  }

  /** The node followed by its parents, up to the root. */
  private ancestorsOf(node: FakeNode): FakeNode[] {
    return node.parentUid ? [node, ...this.ancestorsOf(this.requireNode(node.parentUid))] : [node];
  }

  private pathOf(node: FakeNode): string {
    const names = this.ancestorsOf(node).map((ancestor) => ancestor.name);
    return `/${names.slice(0, -1).reverse().join('/')}`;
  }

  private isTrashed(node: FakeNode): boolean {
    return this.ancestorsOf(node).some((ancestor) => ancestor.trashTime);
  }

  private dropSubtree(uid: string): void {
    for (const node of [...this.nodes.values()]) {
      if (node.parentUid === uid) this.dropSubtree(node.uid);
    }
    this.nodes.delete(uid);
  }
}

function splitPath(remotePath: string): string[] {
  return normalizeRemoteRoot(remotePath).split('/').filter(Boolean);
}
