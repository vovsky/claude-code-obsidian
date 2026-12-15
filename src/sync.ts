import type { SessionFile } from "./discovery";
import { hasConversation, parseSession } from "./parser";
import { renderSession } from "./renderer";
import { noteBaseName, sanitizeName } from "./naming";

export interface VaultAdapter {
  exists(path: string): boolean;
  createFolder(path: string): Promise<void>;
  write(path: string, content: string): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  /** The `session:` id in the frontmatter of an existing note, or null if it has none. */
  sessionIdOf(path: string): Promise<string | null>;
}

const SESSION_LINE = /^session:\s*"?([^"\n]+?)"?\s*$/m;

export function sessionIdFromNote(content: string): string | null {
  if (!content.startsWith("---")) return null;
  const end = content.indexOf("\n---", 3);
  const match = SESSION_LINE.exec(end === -1 ? content : content.slice(0, end));
  return match ? match[1] : null;
}

export interface FileState {
  mtimeMs: number;
  notePath: string;
}

export type SyncState = Record<string, FileState>;

export interface SyncSettings {
  targetFolder: string;
  includeTools: boolean;
  includeThinking: boolean;
}

export interface SyncResult {
  synced: number;
  skipped: number;
  errors: string[];
}

// Bump when parsing or rendering changes, so every note is regenerated on the next sync.
const RENDER_VERSION = 2;

export function renderSettingsKey(settings: SyncSettings): string {
  return `v${RENDER_VERSION}|tools:${settings.includeTools}|thinking:${settings.includeThinking}`;
}

export function invalidateAll(state: SyncState): void {
  for (const key of Object.keys(state)) state[key].mtimeMs = -1;
}

export class SyncEngine {
  constructor(
    private vault: VaultAdapter,
    private readFile: (path: string) => string
  ) {}

  async run(files: SessionFile[], settings: SyncSettings, state: SyncState): Promise<SyncResult> {
    const result: SyncResult = { synced: 0, skipped: 0, errors: [] };

    for (const file of files) {
      try {
        const prev = state[file.path];
        if (prev && prev.mtimeMs >= file.mtimeMs) {
          result.skipped++;
          continue;
        }

        const session = parseSession(this.readFile(file.path), file.sessionId, file.projectFolder);
        if (!hasConversation(session)) {
          // remember the mtime so we don't reparse it every pass, but write nothing
          state[file.path] = { mtimeMs: file.mtimeMs, notePath: prev?.notePath ?? "" };
          result.skipped++;
          continue;
        }

        const projectName = sanitizeName(session.project ?? "") || file.projectFolder;
        const folder = `${settings.targetFolder}/${projectName}`;
        let notePath = `${folder}/${noteBaseName(session)}.md`;
        notePath = await this.resolveCollision(notePath, file.path, session.id, state, prev?.notePath);

        await this.ensureFolder(settings.targetFolder);
        await this.ensureFolder(folder);

        if (prev?.notePath && prev.notePath !== notePath && this.vault.exists(prev.notePath)) {
          await this.vault.rename(prev.notePath, notePath);
        }
        await this.vault.write(notePath, renderSession(session, settings));

        state[file.path] = { mtimeMs: file.mtimeMs, notePath };
        result.synced++;
      } catch (e) {
        result.errors.push(`${file.path}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }

    return result;
  }

  private async ensureFolder(path: string): Promise<void> {
    if (!this.vault.exists(path)) await this.vault.createFolder(path);
  }

  private async resolveCollision(
    notePath: string,
    sourcePath: string,
    sessionId: string,
    state: SyncState,
    prevNotePath: string | undefined
  ): Promise<string> {
    const ownedByOther = Object.entries(state).some(
      ([src, st]) => src !== sourcePath && st.notePath === notePath
    );
    if (!ownedByOther) {
      const untrackedExisting = notePath !== prevNotePath && this.vault.exists(notePath);
      if (!untrackedExisting) return notePath;
      // A note we have no record of. If it is this session's own note (written by an earlier
      // run whose state was lost, e.g. on another device), adopt it instead of duplicating.
      if ((await this.vault.sessionIdOf(notePath)) === sessionId) return notePath;
    }
    return notePath.replace(/\.md$/, ` (${sessionId.slice(0, 8)}).md`);
  }
}
