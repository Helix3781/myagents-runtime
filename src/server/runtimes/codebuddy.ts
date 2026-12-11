// CodeBuddy Runtime — independent runtime backed by the CodeBuddy CLI.
//
// CodeBuddy CLI speaks the Codex app-server (JSON-RPC) protocol, so this
// adapter reuses the entire CodexRuntime protocol stack. It overrides only:
//   1. runtime identity (`type` = 'codebuddy')
//   2. binary resolution (`codebuddy` on PATH instead of `codex`)
//
// Keeping a separate binary name is what lets the real OpenAI Codex CLI keep
// the `codex` slot while CodeBuddy gets its own first-class runtime option.

import type { RuntimeType } from '../../shared/types/runtime';
import type { CodexCommandContext } from './codex-command-context';
import { CodexRuntime } from './codex';

export class CodebuddyRuntime extends CodexRuntime {
  override readonly type: RuntimeType = 'codebuddy';

  protected override resolveContext(
    args: Parameters<CodexRuntime['resolveContext']>[0] = {},
  ): Promise<CodexCommandContext> {
    return super.resolveContext({ ...args, binaryName: 'codebuddy' });
  }
}
