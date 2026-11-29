import test from 'node:test'
import assert from 'node:assert/strict'
import { TODO_PLAN_ID, planUpdate, todoPlanEntries } from '../../src/acp/translate/plan.js'

const todoResult = (todos: unknown, error?: string) => ({
  content: [{ type: 'text', text: 'ok' }],
  details: { operation: 'write', todos, ...(error ? { error } : {}) }
})

test('todoPlanEntries: maps manage_todo_list todos to plan entries', () => {
  assert.deepEqual(
    todoPlanEntries(
      'manage_todo_list',
      todoResult([
        { id: 1, title: 'Read code', description: 'x', status: 'completed' },
        { id: 2, title: ' Write fix ', description: 'y', status: 'in-progress' },
        { id: 3, title: 'Test', description: 'z', status: 'not-started' },
        { id: 4, title: '', description: 'skipped', status: 'not-started' },
        { id: 5, title: 'Odd status', description: 'w', status: 'blocked' }
      ])
    ),
    [
      { content: 'Read code', priority: 'medium', status: 'completed' },
      { content: 'Write fix', priority: 'medium', status: 'in_progress' },
      { content: 'Test', priority: 'medium', status: 'pending' },
      { content: 'Odd status', priority: 'medium', status: 'pending' }
    ]
  )
  assert.deepEqual(todoPlanEntries('manage_todo_list', todoResult([])), [])
})

test('todoPlanEntries: ignores other tools, rejected writes and missing details', () => {
  assert.equal(todoPlanEntries('bash', todoResult([])), null)
  assert.equal(todoPlanEntries('manage_todo_list', todoResult([], 'todoList required')), null)
  assert.equal(todoPlanEntries('manage_todo_list', { content: [] }), null)
  assert.equal(todoPlanEntries('manage_todo_list', null), null)
})

test('planUpdate: plan_update for plan-capable clients, plan otherwise', () => {
  const entries = [{ content: 'A', priority: 'medium', status: 'pending' }] as const

  assert.deepEqual(planUpdate([...entries], true), {
    sessionUpdate: 'plan_update',
    plan: { type: 'items', planId: TODO_PLAN_ID, entries: [...entries] }
  })
  assert.deepEqual(planUpdate([], true), { sessionUpdate: 'plan_removed', planId: TODO_PLAN_ID })
  assert.deepEqual(planUpdate([...entries], false), { sessionUpdate: 'plan', entries: [...entries] })
  assert.deepEqual(planUpdate([], false), { sessionUpdate: 'plan', entries: [] })
})
