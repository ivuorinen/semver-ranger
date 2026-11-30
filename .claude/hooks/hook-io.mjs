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
const OPERATOR = /[;&|\n()]/u

/**
 * Reads a quoted span, from just after its opening quote.
 *
 * Inside double quotes a backslash escapes the next character, and Bash deletes
 * a backslash-newline; inside single quotes every character is literal.
 * @param {string} command The Bash command line.
 * @param {number} start Index just after the opening quote.
 * @param {string} quote The quote character.
 * @returns {[string, number]} The span's text, and the index of its closing quote
 * (the command's length when it is unterminated).
 */
function quotedSpan(command, start, quote) {
  let text = ''
  let i = start
  for (; i < command.length && command[i] !== quote; i++) {
    if (quote === '"' && command[i] === '\\' && i + 1 < command.length) {
      i += 1
      if (command[i] === '\n') continue
    }
    text += command[i]
  }
  return [text, i]
}

/**
 * Reads the word text that starts at one position outside quotes: a quoted span,
 * an escaped character, or a plain one.
 * @param {string} command The Bash command line.
 * @param {number} i Index of a character that is neither an operator nor a space.
 * @returns {[string, number, boolean]} The text, the index of its last character,
 * and whether it belongs to a word (a deleted backslash-newline does not).
 */
function wordPart(command, i) {
  const char = command[i]
  if (char === "'" || char === '"') return [...quotedSpan(command, i + 1, char), true]
  if (char !== '\\' || i + 1 >= command.length) return [char, i, true]
  // Bash deletes a backslash-newline outside single quotes. Kept, the newline
  // became a word of its own, so `npm \<newline> install x` hid the install.
  return command[i + 1] === '\n' ? ['', i + 1, false] : [command[i + 1], i + 1, true]
}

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
  const flush = () => {
    if (inWord) result.at(-1).push(word)
    word = ''
    inWord = false
  }
  for (let i = 0; i < command.length; i++) {
    const char = command[i]
    if (OPERATOR.test(char)) {
      flush()
      if (result.at(-1).length > 0) result.push([])
    } else if (/\s/u.test(char)) {
      flush()
    } else {
      const [text, end, partOfWord] = wordPart(command, i)
      word += text
      if (partOfWord) inWord = true
      i = end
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
