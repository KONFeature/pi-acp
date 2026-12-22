import type { PlanEntry, PlanEntryStatus, SessionUpdate } from '@agentclientprotocol/sdk/unstable'

/** Tool registered by pi-manage-todo-list; its result `details.todos` is the whole list. */
export const TODO_TOOL_NAME = 'manage_todo_list'
export const TODO_PLAN_ID = 'pi-todo-list'

const STATUS: Record<string, PlanEntryStatus> = {
  'not-started': 'pending',
  'in-progress': 'in_progress',
  completed: 'completed'
}

/** Plan entries from a successful `manage_todo_list` result, or null when it carries no list. */
export function todoPlanEntries(toolName: string, result: unknown): PlanEntry[] | null {
  if (toolName !== TODO_TOOL_NAME) return null
  const details = (result as { details?: unknown } | null | undefined)?.details
  if (!details || typeof details !== 'object') return null
  const { todos, error } = details as { todos?: unknown; error?: unknown }
  if (error || !Array.isArray(todos)) return null

  const entries: PlanEntry[] = []
  for (const todo of todos) {
    if (!todo || typeof todo !== 'object') continue
    const { title, status } = todo as { title?: unknown; status?: unknown }
    if (typeof title !== 'string' || !title.trim()) continue
    entries.push({
      content: title.trim(),
      priority: 'medium',
      status: (typeof status === 'string' && STATUS[status]) || 'pending'
    })
  }
  return entries
}

/**
 * `plan_update` (or `plan_removed` for an empty list) for clients that advertise plans,
 * otherwise the original whole-checklist `plan` update.
 */
export function planUpdate(entries: PlanEntry[], planUpdates: boolean): SessionUpdate {
  if (!planUpdates) return { sessionUpdate: 'plan', entries }
  if (!entries.length) return { sessionUpdate: 'plan_removed', planId: TODO_PLAN_ID }
  return { sessionUpdate: 'plan_update', plan: { type: 'items', planId: TODO_PLAN_ID, entries } }
}
