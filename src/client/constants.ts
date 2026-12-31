// Keep in sync with src/shared/projects.ts and src/shared/backups.ts (verified by unit tests)
// so the home entry bundle does not pull Zod schemas just to read two HTTP header names.
export const projectWriteHeader = 'x-omniloom-write'
export const databaseGenerationHeader = 'x-omniloom-generation'
