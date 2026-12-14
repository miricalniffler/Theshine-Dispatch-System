import { PrismaClient } from "@prisma/client";

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

function createClient() {
  const databaseUrl = process.env.DATABASE_URL;
  if (process.env.VERCEL !== "1" || !databaseUrl) return new PrismaClient();

  const url = new URL(databaseUrl);
  if (!url.hostname.endsWith(".pooler.supabase.com")) return new PrismaClient();

  // Vercel instances share database connections through Supabase's transaction pool.
  url.port = "6543";
  url.searchParams.set("pgbouncer", "true");
  if (!url.searchParams.has("connection_limit")) url.searchParams.set("connection_limit", "1");
  return new PrismaClient({ datasourceUrl: url.toString() });
}

export const db = globalForPrisma.prisma ?? createClient();
// Vercel 会在同一个已暖机的运行实例中复用模块。生产环境也保留这个
// Prisma 实例，避免每一个页面/API 请求都重新建立到东京数据库的连接。
globalForPrisma.prisma = db;
export const persistenceMode = "postgresql" as const;
