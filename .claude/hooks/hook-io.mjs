/**
 * Shared pieces of this project's PreToolUse hooks: printing a decision and
 * splitting a Bash command line into words. Kept in one place so the hooks parse
 * commands identically.
 */
import { writeSync } from 'node:fs'

/**
 * Prints the hook decision and exits.
 *
 * Written synchronously, in a loop: process.stdout.write to a pipe queues what
 * does not fit, and the exit straight after dropped it, so a decision over 64 KiB
 * arrived as cut-off JSON. Exiting from the write callback instead would let the
 * caller's code after decide() run on.
 * @param {'ask' | 'deny'} decision The permission decision.
 * @param {string} reason Shown to the user and the agent.
 * @returns {never} Never returns; the process exits.
 * @throws {Error} If stdout fails other than by being full; each hook's own catch
 * then denies.
 */
export function decide(decision, reason) {
  const payload = Buffer.from(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: decision,
        permissionDecisionReason: reason
      }
    })
  )
  let written = 0
  while (written < payload.length) {
    try {
      written += writeSync(1, payload, written)
    } catch (err) {
      // A non-blocking pipe that is full refuses until the reader catches up.
      if (!(err instanceof Error && 'code' in err && err.code === 'EAGAIN')) throw err
    }
  }
  process.exit(0)
}

// A leading `NAME=value` word sets a variable for the command after it.
const ASSIGNMENT = /^[A-Za-z_]\w*=/u

/**
 * Splits a shell command into segments of words, honouring quotes and
 * backslashes. Operators split segments; expansions are not evaluated, so a
 * `$VAR` word stays literal.
 *
 * Leading variable assignments are dropped, so the first word is the command:
 * `NODE_ENV=production npm install lodash` read as the command
 * `NODE_ENV=production` and passed both hooks unchecked.
 * ponytail: a quoted `"A=1" cmd`, which Bash runs as the command `A=1`, is
 * dropped too.
 * @param {string} command The Bash command line.
 * @returns {string[][]} Words of each segment.
 */
export function segments(command) {
  const result = [[]]
  let word = ''
  let inWord = false
  let quote = ''
  const flush = () => {
    if (inWord) result.at(-1).push(word)
    word = ''
    inWord = false
  }
  for (let i = 0; i < command.length; i++) {
    const char = command[i]
    // Bash deletes a backslash-newline outside single quotes. Kept, the newline
    // became a word of its own, so `npm \<newline> install x` hid the install.
    if (char === '\\' && command[i + 1] === '\n' && quote !== "'") {
      i += 1
      continue
    }
    if (quote !== '') {
      if (char === quote) quote = ''
      else if (char === '\\' && quote === '"' && i + 1 < command.length) word += command[++i]
      else word += char
    } else if (char === "'" || char === '"') {
      quote = char
      inWord = true
    } else if (char === '\\' && i + 1 < command.length) {
      word += command[++i]
      inWord = true
    } else if (/[;&|\n()]/u.test(char)) {
      flush()
      if (result.at(-1).length > 0) result.push([])
    } else if (/\s/u.test(char)) {
      flush()
    } else {
      word += char
      inWord = true
    }
  }
  flush()
  return result
    .map(words => {
      const start = words.findIndex(text => !ASSIGNMENT.test(text))
      return start === -1 ? [] : words.slice(start)
    })
    .filter(words => words.length > 0)
}
