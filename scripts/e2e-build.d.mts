export const ROOT: string;
export const SERVER: string;
export function npmRun(script: string, env?: NodeJS.ProcessEnv): void;
export function ensureBuild(env?: NodeJS.ProcessEnv): void;
