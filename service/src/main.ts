import { existsSync } from "node:fs";
import { backup } from "node:sqlite";
import { DatabaseSync } from "node:sqlite";
import { createService } from "./app.js";
import { loadConfig } from "./config.js";

const USAGE = `Usage:
  node main.js --config <file>                  start the service
  node main.js backup <target-file> --config <file>  copy the database to target-file (SQLite online backup)`;

function parseArgs(argv: string[]) {
  const rest: string[] = [];
  let config: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--config") config = argv[++i];
    else rest.push(argv[i]);
  }
  return { config, rest };
}

async function main() {
  const { config: configPath, rest } = parseArgs(process.argv.slice(2));
  if (!configPath) throw new Error(USAGE);
  const config = loadConfig(configPath);

  if (rest[0] === "backup") {
    const target = rest[1];
    if (!target || rest.length > 2) throw new Error(USAGE);
    // opening a missing file would create an empty database and back that up
    if (!existsSync(config.databasePath)) throw new Error(`The database ${config.databasePath} does not exist`);
    const source = new DatabaseSync(config.databasePath, { timeout: 5000 });
    try {
      const pages = await backup(source, target);
      console.log(`Backed up ${config.databasePath} to ${target} (${pages} pages)`);
    } finally {
      source.close();
    }
    return;
  }
  if (rest.length > 0) throw new Error(USAGE);

  const service = await createService(config);
  await service.app.listen({ host: config.listen.host, port: config.listen.port });
  let closing: Promise<void> | undefined;
  const shutdown = (signal: string) => {
    if (closing) return;
    service.app.log.info(`${signal}: shutting down`);
    closing = service.close().then(
      () => process.exit(0),
      (err) => {
        service.app.log.error(err);
        process.exit(1);
      },
    );
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
