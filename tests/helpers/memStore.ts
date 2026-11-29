import * as S from '../../src/services';

/** In-memory stand-in for the SAF folder, with the same contract: create never overwrites, remove only for automatic names. */
export class MemStore implements S.AutoBackupStore {
  location = 'mem'; userVisible = true;
  files = new Map<string, string>(); folder: S.FolderState = 'ready';
  failCreate = false; failList = false; corruptNextWrite = false; failRemove = new Set<string>(); removed: string[] = []; creates = 0; lists = 0; reads = 0;
  async status() { return this.folder; }
  async list() { this.lists++; if (this.failList) throw new Error('listing failed'); return [...this.files].map(([name, t]) => ({ name, size: t.length })); }
  async read(n: string) { this.reads++; const t = this.files.get(n); if (t === undefined) throw new Error('not found'); return t; }
  async create(name: string, text: string) {
    this.creates++; if (this.failCreate) throw new Error('disk full');
    const real = S.uniqueName(this.files.keys(), name);
    this.files.set(real, this.corruptNextWrite ? text.slice(0, text.length / 2) : text); this.corruptNextWrite = false;
    return { name: real, size: text.length };
  }
  async remove(n: string) { if (!S.parseAutoName(n)) throw new Error('not an automatic backup'); if (this.failRemove.has(n)) throw new Error('refused'); this.files.delete(n); this.removed.push(n); }
  autos() { return [...this.files.keys()].filter(n => S.parseAutoName(n)).sort(); }
}
