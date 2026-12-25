import { sql } from 'drizzle-orm'
import { check, index, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core'
import { users } from './auth.ts'
import { messageRole } from './enums.ts'

/**
 * Shape of a recorded tool call. Metadata is untrusted, JSON-serializable data
 * and must be passed through `sanitizeToolCallMetadata` before it is stored, so
 * that raw bearer tokens, cookies and similar secrets never reach the database.
 */
export type ToolCallMetadata = {
  id: string
  name: string
  arguments?: unknown
  [key: string]: unknown
}

export const conversations = pgTable(
  'conversations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    title: text('title'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('conversations_title_not_blank_check', sql`${t.title} IS NULL OR length(btrim(${t.title})) > 0`),
    index('conversations_user_id_idx').on(t.userId),
    index('conversations_user_id_updated_at_idx').on(t.userId, t.updatedAt),
  ],
)

export const messages = pgTable(
  'messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    role: messageRole('role').notNull(),
    content: text('content').notNull().default(''),
    // Tool-call request metadata (assistant messages) and result linkage (tool messages).
    toolCalls: jsonb('tool_calls').$type<ToolCallMetadata[]>(),
    toolCallId: text('tool_call_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check(
      'messages_tool_calls_array_check',
      sql`${t.toolCalls} IS NULL OR jsonb_typeof(${t.toolCalls}) = 'array'`,
    ),
    check(
      'messages_tool_call_id_check',
      sql`${t.toolCallId} IS NULL OR length(btrim(${t.toolCallId})) > 0`,
    ),
    check(
      'messages_tool_role_requires_call_id_check',
      sql`${t.role} <> 'tool' OR ${t.toolCallId} IS NOT NULL`,
    ),
    index('messages_conversation_id_created_at_idx').on(t.conversationId, t.createdAt),
  ],
)
