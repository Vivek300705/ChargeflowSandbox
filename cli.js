#!/usr/bin/env node
import { startSandbox } from "./index.js";

const { url } = await startSandbox({ port: Number(process.env.PORT ?? 4010), hmac: process.env.HMAC === "1", log: console.log });
console.log(`Chargeflow sandbox (unofficial) on ${url}
  x-api-key: sandbox_platform_key   secret for signatures: sandbox_secret
  A merchant (00000000d0c5000000000003) and an open dispute (00000000d0c5000000000004) are ready to use.`);
