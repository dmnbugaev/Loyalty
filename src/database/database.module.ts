import {
  Global,
  Inject,
  Injectable,
  Module,
  type OnApplicationShutdown,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema.js";

export type Db = PostgresJsDatabase<typeof schema>;
export const SQL = Symbol("SQL_CLIENT");
export const DB = Symbol("DATABASE");

/** Closes the pool on shutdown so in-flight queries finish cleanly. */
@Injectable()
export class DbLifetime implements OnApplicationShutdown {
  constructor(@Inject(SQL) private readonly client: postgres.Sql) {}

  onApplicationShutdown(): Promise<void> {
    return this.client.end({ timeout: 5 });
  }
}

@Global()
@Module({
  providers: [
    {
      provide: SQL,
      inject: [ConfigService],
      useFactory: (config: ConfigService): postgres.Sql => {
        const url = config.getOrThrow<string>("database.url");
        return postgres(url, {
          max: 10,
          idle_timeout: 20,
          connect_timeout: 10,
        });
      },
    },
    {
      provide: DB,
      inject: [SQL],
      useFactory: (client: postgres.Sql): Db =>
        drizzle(client, { schema, casing: "snake_case" }),
    },
    DbLifetime,
  ],
  exports: [DB],
})
export class DatabaseModule {}
