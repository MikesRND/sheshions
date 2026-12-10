import assert from 'node:assert/strict'
import test from 'node:test'
import { projectTree } from '../web/src/project-tree.ts'

test('compact shared paths stop at real projects and keep their exact session counts', () => {
  const tree = projectTree(
    new Map<string | null, number>([
      ['/home/dev/gh/team/api/logs', 2],
      ['/home/dev/gh/team/api', 3],
      ['/home/dev/gh/other/api', 1],
      ['/home/dev/gh/team/api-tools', 5],
      [null, 4]
    ])
  )
  const [home] = tree
  assert.equal(tree.length, 1)
  assert.equal(home.label, '/home/dev/gh')
  assert.equal(home.count, undefined)
  assert.deepEqual(
    home.children.map((n) => [n.label, n.count]),
    [
      ['other', undefined],
      ['team', undefined]
    ]
  )
  assert.equal(home.children[0].children[0].path, '/home/dev/gh/other/api')
  const [api, tools] = home.children[1].children
  assert.deepEqual([api.label, api.count, tools.label, tools.count], ['api', 3, 'api-tools', 5])
  assert.deepEqual(api.children, [
    { label: 'logs', path: '/home/dev/gh/team/api/logs', count: 2, children: [] }
  ])
})

test('the filesystem root can be selected and unresolved sessions have no filesystem branch', () => {
  assert.deepEqual(projectTree(new Map([[null, 4]])), [])
  const [root] = projectTree(
    new Map([
      ['/tmp/project', 1],
      ['/', 2],
      ['/home/project', 3]
    ])
  )
  assert.equal(root.path, '/')
  assert.equal(root.count, 2)
  assert.deepEqual(
    root.children.map((n) => n.children[0].path),
    ['/home/project', '/tmp/project']
  )
})
