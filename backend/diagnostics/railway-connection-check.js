#!/usr/bin/env node
require('dotenv').config();
const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();

async function testConnection() {
  try {
    console.log('Testing Railway PostgreSQL connection...');
    const result = await prisma.$queryRaw`SELECT 1 as test`;
    console.log('✅ DATABASE CONNECTION SUCCESSFUL');
    console.log('Connection details:', {
      database: process.env.DATABASE_URL.split('/').pop(),
      host: process.env.DATABASE_URL.split('@')[1].split(':')[0],
    });
    process.exit(0);
  } catch (error) {
    console.error('❌ CONNECTION FAILED:', error.message);
    process.exit(1);
  } finally {
    await prisma.$disconnect();
  }
}

testConnection();
