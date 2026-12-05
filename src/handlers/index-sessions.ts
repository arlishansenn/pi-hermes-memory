/**
 * Index sessions command — /memory-index-sessions imports past sessions into SQLite.
 */

import path from 'node:path';
import fs from 'node:fs';
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { DatabaseManager } from '../store/db.js';
import { indexAllSessions, getSessionStats, retentionCutoffMs } from '../store/session-indexer.js';
import type { MemoryConfig } from '../types.js';
import { AGENT_ROOT, normalizeConfiguredMemoryDir } from '../paths.js';

function resolveSessionsDir(): string {
  return process.env.PI_CODING_AGENT_SESSION_DIR || path.join(AGENT_ROOT, 'sessions');
}

function resolveSessionIndexMemoryDir(config: MemoryConfig): string {
  const defaultGlobalDir = path.join(AGENT_ROOT, 'pi-hermes-memory');
  const configuredMemoryDir = typeof config.memoryDir === 'string'
    ? normalizeConfiguredMemoryDir(config.memoryDir)
    : undefined;
  if (!configuredMemoryDir) return defaultGlobalDir;
  const legacyGlobalDir = path.join(AGENT_ROOT, 'memory');
  return path.resolve(configuredMemoryDir) === path.resolve(legacyGlobalDir)
    ? defaultGlobalDir
    : configuredMemoryDir;
}

export function registerIndexSessionsCommand(pi: ExtensionAPI, config: MemoryConfig): void {
  pi.registerCommand("memory-index-sessions", {
    description: "Import past Pi sessions into the search database",
    handler: async (_args, ctx: ExtensionCommandContext) => {
      // Show initial progress
      ctx.ui.notify('🔍 Scanning session directories...', 'info');

      try {
        const sessionsDir = resolveSessionsDir();
        // Count sessions first for progress display
        let totalFiles = 0;
        let projectDirs: string[] = [];
        if (fs.existsSync(sessionsDir)) {
          projectDirs = fs.readdirSync(sessionsDir)
            .filter(d => fs.statSync(path.join(sessionsDir, d)).isDirectory());
          for (const dir of projectDirs) {
            const files = fs.readdirSync(path.join(sessionsDir, dir))
              .filter(f => f.endsWith('.jsonl'));
            totalFiles += files.length;
          }
        }

        ctx.ui.notify(`📁 Found ${totalFiles} session files across ${projectDirs.length} projects\n⏳ Indexing...`, 'info');

        const memoryDir = resolveSessionIndexMemoryDir(config);
        const dbManager = new DatabaseManager(memoryDir);
        dbManager.setQuickCheckOnOpen(config.quickCheckOnOpen ?? true);

        try {
          // Retention is honored here too: a manual reindex must not re-add the
          // expired sessions the auto pruning just deleted.
          const result = indexAllSessions(dbManager, sessionsDir, undefined, retentionCutoffMs(config.sessionRetentionDays));
          const stats = getSessionStats(dbManager);

          let output = `\n✅ Session indexing complete!\n\n`;
          output += `📊 Results:\n`;
          output += `├─ Sessions processed: ${result.sessionsProcessed}\n`;
          output += `├─ Sessions indexed: ${result.sessionsIndexed}\n`;
          output += `├─ Sessions skipped (already indexed): ${result.sessionsSkipped}\n`;
          if (result.expiredSkipped) {
            output += `├─ Sessions skipped (outside retention): ${result.expiredSkipped}\n`;
          }
          output += `└─ Messages indexed: ${result.messagesIndexed}\n`;

          if (stats.projects.length > 0) {
            output += `\n📁 Projects indexed:\n`;
            for (const p of stats.projects) {
              output += `├─ ${p.project}: ${p.sessions} sessions, ${p.messages} messages\n`;
            }
          }

          // Show totals
          output += `\n📈 Database totals:\n`;
          output += `├─ ${stats.totalSessions} sessions\n`;
          output += `├─ ${stats.totalMessages} messages\n`;
          output += `└─ ${stats.projects.length} projects\n`;

          if (result.errors.length > 0) {
            output += `\n⚠️ Errors (${result.errors.length}):\n`;
            for (const err of result.errors.slice(0, 3)) {
              output += `├─ ${err}\n`;
            }
            if (result.errors.length > 3) {
              output += `└─ ... and ${result.errors.length - 3} more\n`;
            }
          }

          output += `\n💡 Use the session_search tool to search across indexed sessions.`;

          ctx.ui.notify(output, 'info');
        } finally {
          dbManager.close();
        }
      } catch (err) {
        ctx.ui.notify(`❌ Session indexing failed: ${err instanceof Error ? err.message : String(err)}`, 'error');
      }
    },
  });
}
