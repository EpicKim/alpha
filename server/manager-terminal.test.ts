import assert from 'node:assert/strict'
import test from 'node:test'
import { managerTerminal } from './manager-terminal'

test('shell description tells the model its commands already start in the workspace', () => {
  const description = managerTerminal('/tmp/alpha workspace').description
  assert.match(description, /Every command starts in this session's working directory/)
  assert.match(description, /relative paths already resolve there/)
  assert.match(description, /do not prefix commands with cd into that directory/)
})

// The tool block precedes the system prompt in the cached prefix, so a path here
// would give every workspace its own tools cache entry.
test('shell description stays identical across workspaces', () => {
  const description = managerTerminal('C:\\Users\\alpha\\repo').description
  assert.equal(description, managerTerminal('/tmp/alpha workspace').description)
  assert.doesNotMatch(description, /alpha workspace|\/tmp\/|C:\\/)
})
