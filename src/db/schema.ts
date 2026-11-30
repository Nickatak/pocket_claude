/**
 * The database tables. A conversation is one sidebar entry and holds the
 * Claude Code session ID its prompts resume. A message is one user prompt
 * or one assistant reply. The status values of each are explained in
 * docs/GLOSSARY.md.
 */

import { pgTable, text, uuid, timestamp } from "drizzle-orm/pg-core";

export const conversations = pgTable("conversations", {
  id: uuid("id").primaryKey(),
  title: text("title"),
  sessionId: text("session_id"),
  cwd: text("cwd"),
  status: text("status", { enum: ["idle", "running", "stopped", "error"] })
    .notNull()
    .default("idle"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const messages = pgTable("messages", {
  id: uuid("id").primaryKey(),
  conversationId: uuid("conversation_id")
    .notNull()
    .references(() => conversations.id),
  role: text("role", { enum: ["user", "assistant"] }).notNull(),
  status: text("status", {
    enum: ["running", "complete", "stopped", "error"],
  })
    .notNull()
    .default("running"),
  content: text("content"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});
