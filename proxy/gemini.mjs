import { loadEnvFile } from 'node:process';
import { providerConfig } from './providers.mjs';
import { geminiArgs, geminiEnv, geminiSessionHeaders, launchGoogleCliWithRelay } from './gemini-config.mjs';

try { loadEnvFile(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
const config = providerConfig();

await launchGoogleCliWithRelay({
  agent: 'gemini',
  binary: 'gemini',
  label: 'Gemini CLI',
  config,
  buildArgs: geminiArgs,
  buildEnv: geminiEnv,
  buildHeaders: geminiSessionHeaders,
});
