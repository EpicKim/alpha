import assert from 'node:assert/strict'
import test from 'node:test'
import { managerTerminal } from './manager-terminal'

test('shell description names the directory every command starts in', () => {
  const description = managerTerminal('/tmp/alpha workspace').description
  assert.match(description, /Every command starts in the working directory "\/tmp\/alpha workspace"/)
  assert.match(description, /relative paths already resolve there/)
  assert.match(description, /do not prefix commands with cd into that directory/)
})

test('shell description normalizes windows separators in the working directory', () => {
  const description = managerTerminal('C:\\Users\\alpha\\repo').description
  assert.match(description, /working directory "C:\/Users\/alpha\/repo"/)
  assert.doesNotMatch(description, /C:\\\\Users/)
})
