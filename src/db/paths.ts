import { fileURLToPath } from 'node:url'

// These paths resolve from both src/db/*.ts (tsx) and dist/db/*.js (compiled).
export const DATASET_DIR = fileURLToPath(new URL('../../data/source/twiggy_genie_v1/', import.meta.url))
export const MIGRATIONS_DIR = fileURLToPath(new URL('../../drizzle/', import.meta.url))
