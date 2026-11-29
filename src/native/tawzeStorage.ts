import { registerPlugin } from '@capacitor/core';

/** Typed surface of the local Android plugin `TawzeStoragePlugin.java` (Storage Access Framework). Android only. */
export type FolderState = 'not-configured' | 'revoked' | 'missing' | 'ready';
export interface NativeFile { name: string; size: number; modified: number }
export interface TawzeStoragePlugin {
  pickBackupDirectory(): Promise<{ cancelled: boolean; wrongFolder?: boolean; selected?: string }>;
  getDirectoryStatus(): Promise<{ state: FolderState; label: string }>;
  listFiles(): Promise<{ files: NativeFile[] }>;
  readFile(o: { name: string }): Promise<{ text: string }>;
  createFile(o: { name: string; text: string }): Promise<{ name: string; size: number }>;
  removeFile(o: { name: string }): Promise<void>;
  exportFile(o: { name: string; text: string }): Promise<{ cancelled: boolean; name?: string; size?: number }>;
}
export const TawzeStorage = registerPlugin<TawzeStoragePlugin>('TawzeStorage');
