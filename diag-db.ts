import { PrismaClient } from '@prisma/client';
import 'dotenv/config';

async function main() {
  const prisma = new PrismaClient();
  try {
    const res = await prisma.$queryRaw`SELECT 1 as test`;
    console.log('Database connected successfully:', res);
  } catch (e) {
    console.error('Test error:', e);
  } finally {
    await prisma.$disconnect();
  }
}

main();
