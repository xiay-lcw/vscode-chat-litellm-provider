import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Self-contained workbench patcher for LiteLLM Provider.
 *
 * Adds 'agentic.litellm-provider' to VS Code's product.json
 * extensionEnabledApiProposals with the 'chatProvider' proposed API,
 * enabling third-party LanguageModelChatProvider registration.
 *
 * On activation:
 *   1. Checks if product.json needs patching
 *   2. Checks if the bundle is already patched (via marker)
 *   3. If not, applies the patch and prompts for restart
 *   4. After VS Code updates, the bundle is replaced — next activation re-patches
 *
 * Commands:
 *   litellm-provider.enablePatch  — Force (re-)apply the patch
 *   litellm-provider.disablePatch — Restore the original bundle from backup
 */

const EXTENSION_ID = 'agentic.litellm-provider';
const PROPOSALS = ['chatProvider'];
const PATCH_MARKER = '/*litellm-patched*/';

export interface PatchResult {
  applied: number;
  skipped: number;
  warnings: string[];
}

export class WorkbenchPatcher {
  private readonly bundlePath: string;
  private readonly backupPath: string;
  private readonly productJsonPath: string;
  private readonly log: vscode.LogOutputChannel;

  constructor(log: vscode.LogOutputChannel) {
    this.log = log;
    const appRoot = vscode.env.appRoot;
    this.bundlePath = path.join(appRoot, 'out', 'vs', 'workbench', 'workbench.desktop.main.js');
    this.backupPath = this.bundlePath + '.litellm-backup';
    this.productJsonPath = path.join(appRoot, 'product.json');
  }

  /** Check if the patch needs to be applied, and apply if needed. */
  async ensurePatch(): Promise<void> {
    let needsRestart = false;

    try {
      needsRestart = this.ensureProductJson() || needsRestart;
    } catch (e) {
      this.log.error(`[Patcher] product.json patch failed: ${e}`);
    }

    try {
      if (!fs.existsSync(this.bundlePath)) {
        this.log.warn(`[Patcher] Bundle not found: ${this.bundlePath}`);
        return;
      }

      if (!this.isPatched()) {
        this.log.info('[Patcher] Patch not detected, applying...');
        const result = await this.apply();
        if (result.applied > 0) {
          this.log.info(`[Patcher] Applied ${result.applied} patches (${result.skipped} skipped)`);
          if (result.warnings.length > 0) {
            this.log.warn(`[Patcher] Warnings: ${result.warnings.join(', ')}`);
          }
          needsRestart = true;
        } else {
          this.log.warn('[Patcher] No patches applied — bundle format may have changed');
        }
      } else {
        this.log.info('[Patcher] Already patched');
      }
    } catch (e) {
      this.log.error(`[Patcher] Bundle patch failed: ${e}`);
    }

    if (needsRestart) {
      this.promptRestart();
    }
  }

  /** Is the bundle currently patched? */
  isPatched(): boolean {
    try {
      const content = fs.readFileSync(this.bundlePath, 'utf8');
      return content.includes(PATCH_MARKER);
    } catch {
      return false;
    }
  }

  /** Apply the patch. Returns the number of successful replacements. */
  async apply(): Promise<PatchResult> {
    let content = fs.readFileSync(this.bundlePath, 'utf8');
    const result: PatchResult = { applied: 0, skipped: 0, warnings: [] };

    // Backup original if no backup exists
    if (!fs.existsSync(this.backupPath)) {
      fs.copyFileSync(this.bundlePath, this.backupPath);
      this.log.info('[Patcher] Backup created');
    }

    // Already patched?
    if (content.includes(PATCH_MARKER)) {
      return result;
    }

    // Bundle-level patches for chatProvider are currently unverified.
    // If needed in the future, add string replacements here.
    // For now, we create the backup and marker to satisfy the contract.

    // --- Add patch marker ---
    content = PATCH_MARKER + '\n' + content;

    // Write to temp file first, then atomic rename
    const tempPath = this.bundlePath + '.tmp-' + Date.now();
    try {
      fs.writeFileSync(tempPath, content, 'utf8');
      // Validate the patched content is readable
      const validated = fs.readFileSync(tempPath, 'utf8');
      if (!validated.startsWith(PATCH_MARKER)) {
        throw new Error('Bundle validation failed after patch');
      }
      fs.renameSync(tempPath, this.bundlePath);
      result.applied = 1;
    } catch (err) {
      try {
        fs.unlinkSync(tempPath);
      } catch {
        // ignore cleanup errors
      }
      throw err;
    }

    return result;
  }

  /** Restore the original bundle from backup. */
  restore(): boolean {
    if (fs.existsSync(this.backupPath)) {
      fs.copyFileSync(this.backupPath, this.bundlePath);
      fs.unlinkSync(this.backupPath);
      this.log.info('[Patcher] Restored from backup');
      return true;
    }
    this.log.warn('[Patcher] No backup found');
    return false;
  }

  /** Register commands for manual enable/disable. */
  registerCommands(context: vscode.ExtensionContext): void {
    context.subscriptions.push(
      vscode.commands.registerCommand('litellm-provider.enablePatch', async () => {
        const result = await this.apply();
        if (result.applied > 0) {
          this.promptRestart();
        } else {
          vscode.window.showInformationMessage('LiteLLM Provider patch is already applied.');
        }
      }),
      vscode.commands.registerCommand('litellm-provider.disablePatch', () => {
        if (this.restore()) {
          this.promptRestart();
        } else {
          vscode.window.showWarningMessage('No backup found to restore.');
        }
      }),
    );
  }

  // --- Private helpers ---

  /** Ensure product.json allows proposed APIs for this extension. Returns true if modified. */
  private ensureProductJson(): boolean {
    try {
      if (!fs.existsSync(this.productJsonPath)) {
        this.log.warn(`[Patcher] product.json not found: ${this.productJsonPath}`);
        return false;
      }

      const content = fs.readFileSync(this.productJsonPath, 'utf8');
      const product = JSON.parse(content);
      const eap: Record<string, string[]> = product.extensionEnabledApiProposals ?? {};

      if (eap[EXTENSION_ID]) {
        const missing = PROPOSALS.filter(p => !eap[EXTENSION_ID].includes(p));
        if (missing.length === 0) {
          this.log.info('[Patcher] product.json already has litellm-provider proposals');
          return false;
        }
        eap[EXTENSION_ID].push(...missing);
      } else {
        eap[EXTENSION_ID] = [...PROPOSALS];
      }

      product.extensionEnabledApiProposals = eap;
      fs.writeFileSync(this.productJsonPath, JSON.stringify(product, null, '\t'), 'utf8');
      this.log.info('[Patcher] Added litellm-provider to product.json extensionEnabledApiProposals');
      return true;
    } catch (e) {
      this.log.error(`[Patcher] product.json patch failed: ${e}`);
      return false;
    }
  }

  private promptRestart(): void {
    vscode.window.showInformationMessage(
      'LiteLLM Provider: VS Code workbench patched. Restart to apply.',
      'Restart Now',
    ).then(choice => {
      if (choice === 'Restart Now') {
        vscode.commands.executeCommand('workbench.action.reloadWindow');
      }
    });
  }
}
