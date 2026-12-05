import { loadEnvFile } from 'node:process';
import { providerConfig } from './providers.mjs';
import {
  agyArgs,
  agyEnv,
  agySessionHeaders,
  hasAgyGeminiProviderConfigured,
  launchGoogleCliWithRelay,
} from './gemini-config.mjs';

try { loadEnvFile(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
const config = providerConfig();

await launchGoogleCliWithRelay({
  agent: 'agy',
  binary: process.env.AGY_BIN || 'agy',
  label: 'Antigravity CLI',
  config,
  buildArgs: agyArgs,
  buildEnv: agyEnv,
  buildHeaders: agySessionHeaders,
  beforeSpawn: (env) => {
    const useAdc = String(env.AGY_ADC_AUTH || '').toLowerCase() === 'true';
    if (env.GEMINI_API_KEY && !useAdc && !hasAgyGeminiProviderConfigured()) {
      console.error('Note: GEMINI_API_KEY is set, so to route `agy` through the RayTrace proxy ensure ~/.gemini/antigravity-cli/settings.json has {"modelProvider": "gemini"}.');
    }
  },
});
