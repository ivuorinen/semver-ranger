import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

// The project's agent hooks live outside src/, so coverage does not reach them;
// these run each hook as Claude Code does, on this repository's own files.
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

interface HookOutput {
  hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string }
}

/**
 * Runs a PreToolUse hook on a Bash command.
 * @param {string} hook The hook's file name under .claude/hooks.
 * @param {string} command The Bash command line.
 * @returns {HookOutput | null} The decision, or null when the hook allows silently.
 */
function runHook(hook: string, command: string): HookOutput | null {
  const stdout = execFileSync(process.execPath, [join(ROOT, '.claude', 'hooks', hook)], {
    // Built from entries: the payload's snake_case keys are Claude Code's, not ours.
    input: JSON.stringify(
      Object.fromEntries([
        ['tool_name', 'Bash'],
        ['tool_input', { command }],
        ['cwd', ROOT]
      ])
    ),
    env: { ...process.env, CLAUDE_PROJECT_DIR: ROOT },
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024
  })
  return stdout === '' ? null : (JSON.parse(stdout) as HookOutput)
}

/**
 * Reads a hook's decision on a Bash command.
 * @param {string} hook The hook's file name under .claude/hooks.
 * @param {string} command The Bash command line.
 * @returns {string | null} `ask` or `deny`, or null when the hook allows silently.
 */
function decision(hook: string, command: string): string | null {
  return runHook(hook, command)?.hookSpecificOutput.permissionDecision ?? null
}

describe('runtime-deps-guard', () => {
  const guard = 'runtime-deps-guard.mjs'

  it('asks before a runtime install and lets a dev install pass', () => {
    assert.strictEqual(decision(guard, 'npm install lodash'), 'ask')
    assert.strictEqual(decision(guard, 'npm install -D lodash'), null)
  })

  // Regression: the assignment was read as the command, so the install passed.
  it('sees the install behind a variable assignment', () => {
    assert.strictEqual(decision(guard, 'NODE_ENV=production npm install lodash'), 'ask')
    assert.strictEqual(decision(guard, 'A=1 B=2 npm install -D lodash'), null)
  })

  // Regression: only the second word was taken as the command, so an option
  // before it, with or without a value, hid the install.
  it('finds the command after npm options', () => {
    assert.strictEqual(decision(guard, 'npm --prefix . install lodash'), 'ask')
    assert.strictEqual(decision(guard, 'npm --prefix=. install lodash'), 'ask')
    assert.strictEqual(decision(guard, 'npm --loglevel silent pkg set dependencies.x=1'), 'ask')
    assert.strictEqual(decision(guard, 'npm -g install lodash'), null)
    assert.strictEqual(decision(guard, 'npm --global install lodash'), null)
  })

  // Regression: only `dependencies.<name>=` was matched, so a bracketed key or a
  // whole-block assignment added a runtime dependency without asking.
  it('asks before npm pkg sets a runtime dependency in any key form', () => {
    for (const command of [
      'npm pkg set dependencies.lodash=^4',
      'npm pkg set dependencies[lodash]=^4',
      `npm pkg set 'dependencies={"lodash":"^4"}' --json`,
      `npm pkg set 'optionalDependencies={"x":"1"}' --json`
    ]) {
      assert.strictEqual(decision(guard, command), 'ask', command)
    }
    assert.strictEqual(decision(guard, `npm pkg set 'devDependencies={"x":"1"}' --json`), null)
  })

  // Regression: a line continuation left its newline as a word, so the command
  // read as `npm` with the subcommand "\n".
  it('joins lines continued with a backslash, as Bash does', () => {
    assert.strictEqual(decision(guard, 'npm \\\n  install lodash'), 'ask')
    assert.strictEqual(decision(guard, 'npm "inst\\\nall" lodash'), 'ask')
    assert.strictEqual(decision(guard, "npm 'inst\\\nall' lodash"), null)
  })

  // Regression: the decision was written to a pipe and the process exited at once,
  // so a payload larger than the pipe could hold arrived cut off, as broken JSON.
  it('writes a decision larger than a pipe buffer in full', () => {
    const names = Array.from({ length: 6000 }, (_, i) => `some-long-package-name-${i}`)
    const output = runHook(guard, `npm install ${names.join(' ')}`)
    assert.ok(output?.hookSpecificOutput.permissionDecisionReason.includes(names.at(-1) ?? ''))
  })
})

describe('deleted-path-refs', () => {
  const hook = 'deleted-path-refs.mjs'
  // Imported by the other hooks, so removing or moving it leaves references behind.
  const helper = '.claude/hooks/hook-io.mjs'

  it('asks before removing a file other files name', () => {
    assert.strictEqual(decision(hook, `rm ${helper}`), 'ask')
    assert.strictEqual(decision(hook, 'rm no-such-file.txt'), null)
  })

  // Regression: the assignment was read as the command, so the removal passed.
  it('sees the removal behind a variable assignment', () => {
    assert.strictEqual(decision(hook, `LC_ALL=C rm ${helper}`), 'ask')
  })

  // Regression: with the destination given by -t, the last operand is a source,
  // but it was dropped as the destination and only the directory was checked.
  it('checks every source of mv when -t names the destination', () => {
    for (const command of [
      `mv -t /tmp ${helper}`,
      `mv --target-directory /tmp ${helper}`,
      `mv --target-directory=/tmp ${helper}`,
      `mv -t/tmp ${helper}`
    ]) {
      assert.strictEqual(decision(hook, command), 'ask', command)
    }
    assert.strictEqual(decision(hook, `mv ${helper} /tmp/x`), 'ask')
    assert.strictEqual(decision(hook, `cp ${helper} /tmp/x`), null)
  })

  // Regression: git -C was skipped as an option, so the operand was looked up
  // from the project root, where no such file is tracked.
  it('resolves git operands from the -C directories', () => {
    assert.strictEqual(decision(hook, 'git -C .claude/hooks rm hook-io.mjs'), 'ask')
    assert.strictEqual(decision(hook, 'git -C .claude -C hooks rm hook-io.mjs'), 'ask')
    assert.strictEqual(decision(hook, `git -C ${ROOT} rm ${helper}`), 'ask')
    assert.strictEqual(decision(hook, 'git -C .claude rm hook-io.mjs'), null)
  })
})
