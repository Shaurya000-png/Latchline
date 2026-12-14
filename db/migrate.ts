import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { newDirectPool } from "../src/db.js";

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "migrations");

/**
 * Execute each SQL statement individually so DDL like DROP INDEX CONCURRENTLY
 * runs outside an implicit multi-statement transaction block.
 */
function splitStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = "";
  let inDollarQuote = false;
  const lines = sql.split("\n");

  for (const line of lines) {
    const trimmed = line.trim();
    if (!inDollarQuote && trimmed.startsWith("--")) continue;

    let i = 0;
    while (i < line.length) {
      if (line[i] === "$" && line[i + 1] === "$") {
        inDollarQuote = !inDollarQuote;
        current += "$$";
        i += 2;
        continue;
      }
      if (!inDollarQuote && line[i] === ";") {
        const stmt = current.trim();
        if (stmt) statements.push(stmt);
        current = "";
        i += 1;
        continue;
      }
      current += line[i];
      i += 1;
    }
    current += "\n";
  }

  const tail = current.trim();
  if (tail) statements.push(tail);
  return statements;
}

export async function runMigrations(): Promise<void> {
  const pool = newDirectPool(2, "migrate");
  try {
    const files = readdirSync(migrationsDir)
      .filter((f) => f.endsWith(".sql"))
      .sort();
    for (const file of files) {
      const statements = splitStatements(readFileSync(join(migrationsDir, file), "utf8"));
      for (const stmt of statements) {
        await pool.query(stmt);
      }
    }
  } finally {
    await pool.end();
  }
}

if (process.argv[1]?.replace(/\\/g, "/").endsWith("db/migrate.ts")) {
  runMigrations()
    .then(() => console.log("migrations applied"))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
