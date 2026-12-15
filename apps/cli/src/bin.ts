#!/usr/bin/env node
import { runCli } from './index.js';

const code = await runCli(process.argv);
process.exitCode = code;
