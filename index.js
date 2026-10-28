import { applyGitManager } from './src/plugin.js';

export const inject = ['tools'];

export function apply(ctx, config) {
  return applyGitManager(ctx, config);
}
