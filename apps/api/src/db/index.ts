import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { env } from "../env.js";
import * as schema from "./schema.js";

const parsedMax = Number(process.env.DB_POOL_MAX);

export const pool = new Pool({
  connectionString: env.DATABASE_URL,
  max: Number.isFinite(parsedMax) && parsedMax > 0 ? parsedMax : 25,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
});

pool.on("error", (err) => {
  console.error("Unexpected PostgreSQL pool error:", err);
});

export const db = drizzle(pool, { schema });
