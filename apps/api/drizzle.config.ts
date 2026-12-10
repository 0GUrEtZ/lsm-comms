import { config } from "dotenv";
import path from "node:path";
import { defineConfig } from "drizzle-kit";

config({ path: path.resolve(process.cwd(), "../../.env") });

export default defineConfig({
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  dialect: "postgresql",
  dbCredentials: {
    url: process.env.DATABASE_URL ?? "postgresql://lsm:lsm_dev_password@localhost:5432/lsm_comms",
  },
});
