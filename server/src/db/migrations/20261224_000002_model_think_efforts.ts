import type { Db } from '../types.js';

export function up(db: Db): void {
  const hasEfforts = db.prepare("SELECT 1 FROM pragma_table_info('models') WHERE name='think_efforts_json'").get();
  if (!hasEfforts) db.exec('ALTER TABLE models ADD COLUMN think_efforts_json TEXT');
  const hasThinkingType = db.prepare("SELECT 1 FROM pragma_table_info('models') WHERE name='supports_thinking_type'").get();
  if (!hasThinkingType) db.exec('ALTER TABLE models ADD COLUMN supports_thinking_type TEXT');
}

export function down(db: Db): void {
  const hasEfforts = db.prepare("SELECT 1 FROM pragma_table_info('models') WHERE name='think_efforts_json'").get();
  if (hasEfforts) db.exec('ALTER TABLE models DROP COLUMN think_efforts_json');
  const hasThinkingType = db.prepare("SELECT 1 FROM pragma_table_info('models') WHERE name='supports_thinking_type'").get();
  if (hasThinkingType) db.exec('ALTER TABLE models DROP COLUMN supports_thinking_type');
}
