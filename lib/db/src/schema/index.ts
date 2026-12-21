// Export your models here. Add one export per file
// export * from "./posts";
//
// Each model/table should ideally be split into different files.
// Each model/table should define a Drizzle table, insert schema, and types:
//
//   import { pgTable, text, serial } from "drizzle-orm/pg-core";
//   import { createInsertSchema } from "drizzle-zod";
//   import { z } from "zod/v4";
//
//   export const postsTable = pgTable("posts", {
//     id: serial("id").primaryKey(),
//     title: text("title").notNull(),
//   });
//
//   export const insertPostSchema = createInsertSchema(postsTable).omit({ id: true });
//   export type InsertPost = z.infer<typeof insertPostSchema>;
//   export type Post = typeof postsTable.$inferSelect;

export * from "./calendar";
export * from "./settings";
export * from "./rates";
export * from "./bookings";
export * from "./booking-extensions";
export * from "./enquiries";
export * from "./contacts";
export * from "./messages";
export * from "./mail";

export * from "./guests";
export * from "./payments";
export * from "./security-deposits";
export * from "./gateway";
export * from "./reviews";
export * from "./collabs";
export * from "./booking-edits";
export * from "./ryan-booking-updates";
