CREATE TABLE `event_cursor` (
  `scope_id` text PRIMARY KEY NOT NULL,
  `event_id` text NOT NULL,
  `updated_at` integer NOT NULL
);
